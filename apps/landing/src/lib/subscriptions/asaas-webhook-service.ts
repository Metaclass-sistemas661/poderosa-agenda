import 'server-only'

import { randomInt } from 'node:crypto'
import { render } from '@react-email/render'
import { createAdminClient } from '@/lib/supabase/admin'
import type { Database, Json } from '@/lib/database.types'
import { AsaasGateway } from '@/lib/integrations/payments'
import { resolveCanonicalPublicSiteUrl } from '@/lib/site-url'
import { resend, EMAIL_FROM } from '@/lib/resend'
import { log } from '@/lib/observability/logger'
import WelcomeEmail from '@/emails/WelcomeEmail'
import SalonStatusEmail from '@/emails/SalonStatusEmail'
import {
  buildWebhookIdempotencyKey,
  CANCELLATION_EVENTS,
  computeNextPlanExpiration,
  computeOverdueGraceUntil,
  getPlanMinimumPrice,
  getUnusedSiblingPaymentLinkIds,
  isMissingDatabaseColumnError,
  isSupersededSubscriptionEvent,
  normalizeAsaasAccessToken,
  OVERDUE_EVENTS,
  PAID_EVENTS,
  PAID_STATUSES,
  parsePaymentReferenceIds,
  resolvePlanType,
  type AsaasWebhookPayload,
} from './asaas-lifecycle'

type Admin = ReturnType<typeof createAdminClient>
type SalonRow = Database['public']['Tables']['salons']['Row']
type AccessRequestRow = Database['public']['Tables']['access_requests']['Row']

const PROVISIONABLE = new Set(['pending', 'awaiting_payment', 'payment_confirmed', 'provisioning', 'failed'])
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const SAFE_ASAAS_ID_REGEX = /^[a-zA-Z0-9-]{4,64}$/

const MIGRATION_30_OPTIONAL_COLUMNS = [
  'asaas_customer_id',
  'asaas_subscription_id',
  'asaas_payment_link_id',
  'subscription_status',
  'subscription_grace_until',
] as const

function getNextPublicSiteUrl(): string {
  return resolveCanonicalPublicSiteUrl()
}

/** Gera senha temporária com CSPRNG garantindo todas as classes de caracteres. */
function generateTemporaryPassword(length = 14): string {
  const sets = ['ABCDEFGHJKLMNPQRSTUVWXYZ', 'abcdefghijkmnpqrstuvwxyz', '23456789', '!@#$%*']
  const all = sets.join('')
  const chars = sets.map((s) => s[randomInt(s.length)])
  while (chars.length < length) {
    chars.push(all[randomInt(all.length)])
  }
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1)
    ;[chars[i], chars[j]] = [chars[j], chars[i]]
  }
  return chars.join('')
}

/**
 * Atualiza public.salons com fallback seguro para colunas opcionais da Migration 30
 * (garante compatibilidade sem erro caso o código seja implantado antes do SQL).
 */
async function safeUpdateSalon(
  admin: Admin,
  salonId: string,
  patch: Database['public']['Tables']['salons']['Update']
): Promise<void> {
  const fullPatch = { ...patch, updated_at: new Date().toISOString() }
  const { error } = await admin.from('salons').update(fullPatch).eq('id', salonId)
  if (!error) return

  if (!isMissingDatabaseColumnError(error)) {
    throw error
  }

  const fallbackPatch: Record<string, unknown> = { ...fullPatch }
  for (const col of MIGRATION_30_OPTIONAL_COLUMNS) {
    delete fallbackPatch[col]
  }
  if (Object.keys(fallbackPatch).length === 0) return

  const { error: retryErr } = await admin
    .from('salons')
    .update(fallbackPatch as Database['public']['Tables']['salons']['Update'])
    .eq('id', salonId)

  if (retryErr && !isMissingDatabaseColumnError(retryErr)) {
    throw retryErr
  }
}

async function safeFindSalonByColumn(
  admin: Admin,
  column: 'asaas_subscription_id' | 'asaas_payment_link_id' | 'asaas_customer_id' | 'id',
  value: string
): Promise<SalonRow | null> {
  const { data, error } = await admin
    .from('salons')
    .select('*')
    .eq(column, value)
    .is('deleted_at', null)
    .maybeSingle()

  if (error) {
    if (isMissingDatabaseColumnError(error)) return null
    throw error
  }
  return (data as SalonRow | null) ?? null
}

async function writeAuditEvent(
  admin: Admin,
  params: {
    operation: string
    salonId: string
    targetTable: string
    targetId: string
    status?: 'SUCCESS' | 'FAILED' | 'ERROR'
    metadata?: Record<string, unknown>
  }
) {
  try {
    await admin.from('audit_logs').insert({
      operation: params.operation,
      salon_id: params.salonId,
      target_table: params.targetTable,
      target_id: params.targetId,
      status: params.status ?? 'SUCCESS',
      metadata: (params.metadata ?? {}) as Record<string, string | number | boolean | null>,
    })
  } catch (err) {
    log.warn('[WEBHOOK_ASAAS] Non-blocking audit log failure', {
      operation: params.operation,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

async function sendEmailWithOutboxFallback(
  admin: Admin,
  params: { to: string; subject: string; html: string; tag: string }
) {
  try {
    const sent = await resend.emails.send({
      from: EMAIL_FROM,
      to: params.to,
      subject: params.subject,
      html: params.html,
    })
    if (sent.error) throw new Error(sent.error.message)
    log.info(`[WEBHOOK_ASAAS] ${params.tag} email sent`, { emailId: sent.data?.id })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    log.error(`[WEBHOOK_ASAAS] ${params.tag} email failed, queued in outbox`, err instanceof Error ? err : undefined, { msg })
    await admin.from('email_outbox').insert({
      to_email: params.to,
      subject: params.subject,
      html_body: params.html,
      status: 'pending',
      attempts: 0,
      last_error: msg.slice(0, 500),
    })
  }
}

async function findAuthUserIdByEmail(admin: Admin, email: string): Promise<string | null> {
  const target = email.toLowerCase()
  for (let page = 1; page <= 50; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 200 })
    if (error) throw error
    const hit = data.users.find((u) => u.email?.toLowerCase() === target)
    if (hit) return hit.id
    if (data.users.length < 200) return null
  }
  return null
}

async function markWebhook(admin: Admin, externalId: string, patch: Record<string, unknown>) {
  const { error } = await admin
    .from('payment_webhooks')
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq('provider', 'asaas')
    .eq('external_id', externalId)
  if (error) {
    log.error('[WEBHOOK_ASAAS] Failed to update payment_webhooks', error as unknown as Error, { externalId })
  }
}

async function markRequestFailure(admin: Admin, requestId: string, message: string) {
  await admin
    .from('access_requests')
    .update({ provisioning_error: message, updated_at: new Date().toISOString() })
    .eq('id', requestId)
}

/**
 * Resolve o salão e/ou solicitação usando externalReference, subscriptionId, paymentLinkId ou customerId.
 * Garante continuidade mesmo quando cobranças recorrentes futuras omitem externalReference.
 */
async function resolveTenantContextForAsaas(
  admin: Admin,
  asaas: AsaasGateway,
  refs: {
    externalReference?: string | null
    subscriptionId?: string | null
    paymentLinkId?: string | null
    customerId?: string | null
  }
): Promise<{
  salon: SalonRow | null
  accessRequest: AccessRequestRow | null
  resolvedReference: string | null
}> {
  let resolvedRef = refs.externalReference?.trim() || null
  let salon: SalonRow | null = null
  let accessRequest: AccessRequestRow | null = null

  // 1. Tentar por asaas_subscription_id salvo em salons
  if (refs.subscriptionId) {
    salon = await safeFindSalonByColumn(admin, 'asaas_subscription_id', refs.subscriptionId)
    if (!salon && !resolvedRef) {
      const subDetails = await asaas.getSubscription(refs.subscriptionId).catch(() => null)
      if (subDetails?.externalReference) {
        resolvedRef = subDetails.externalReference.trim()
      }
    }
  }

  // 2. Tentar por paymentLink salvo em access_requests.payment_reference ou salons.asaas_payment_link_id
  if (!salon && refs.paymentLinkId) {
    const safeLinkId = SAFE_ASAAS_ID_REGEX.test(refs.paymentLinkId) ? refs.paymentLinkId : null
    if (safeLinkId) {
      const { data: candidates } = await admin
        .from('access_requests')
        .select('*')
        .or(`payment_reference.eq.${safeLinkId},payment_reference.ilike.%${safeLinkId}%`)
        .limit(5)

      const matched = (candidates ?? []).find((row) =>
        parsePaymentReferenceIds(row.payment_reference).includes(safeLinkId)
      )
      if (matched) {
        accessRequest = matched
      }
    }

    if (!accessRequest) {
      salon = await safeFindSalonByColumn(admin, 'asaas_payment_link_id', refs.paymentLinkId)
    }

    if (!accessRequest && !salon && !resolvedRef) {
      const linkDetails = await asaas.getPaymentLink(refs.paymentLinkId).catch(() => null)
      if (linkDetails?.externalReference) {
        resolvedRef = linkDetails.externalReference.trim()
      }
    }
  }

  // 3. Tentar por externalReference (access_requests.id ou salons.id)
  if (resolvedRef && UUID_REGEX.test(resolvedRef)) {
    if (!accessRequest) {
      const { data: reqRow } = await admin
        .from('access_requests')
        .select('*')
        .eq('id', resolvedRef)
        .maybeSingle()
      accessRequest = reqRow ?? null
    }

    if (!salon && accessRequest?.provisioned_salon_id) {
      salon = await safeFindSalonByColumn(admin, 'id', accessRequest.provisioned_salon_id)
    }

    if (!salon) {
      salon = await safeFindSalonByColumn(admin, 'id', resolvedRef)
    }
  }

  // 4. Fallback por asaas_customer_id se já vinculado anteriormente
  if (!salon && refs.customerId) {
    salon = await safeFindSalonByColumn(admin, 'asaas_customer_id', refs.customerId)
  }

  // 5. Carregar access_request vinculado ao salão para inferência fiel de plan_type
  if (salon && !accessRequest) {
    const { data: reqBySalon } = await admin
      .from('access_requests')
      .select('*')
      .eq('provisioned_salon_id', salon.id)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()
    accessRequest = reqBySalon ?? null
  }

  return { salon, accessRequest, resolvedReference: resolvedRef }
}

function createAsaasClient(): AsaasGateway {
  const gateway = new AsaasGateway()
  gateway.initialize(normalizeAsaasAccessToken(process.env.ASAAS_ACCESS_TOKEN))
  return gateway
}

export async function processAsaasWebhookEvent(params: {
  payload: AsaasWebhookPayload
  rawBody: unknown
  ipAddress: string | null
  userAgent: string | null
}): Promise<{ statusCode: number; body: Record<string, unknown> }> {
  const { payload, rawBody, ipAddress, userAgent } = params
  const { event, payment, subscription, id: eventId } = payload

  const isPaid = PAID_EVENTS.has(event)
  const isOverdue = OVERDUE_EVENTS.has(event)
  const isCancel = CANCELLATION_EVENTS.has(event)

  if (!isPaid && !isOverdue && !isCancel) {
    return { statusCode: 200, body: { received: true, status: 'ignored_event' } }
  }

  const entityId = isCancel ? subscription?.id : payment?.id
  if (!entityId) {
    return { statusCode: 200, body: { received: true, status: 'ignored_missing_entity' } }
  }

  const idempotencyKey = buildWebhookIdempotencyKey(event, entityId)
  const admin = createAdminClient()

  // Idempotência + lock contra concorrência
  const { data: existing } = await admin
    .from('payment_webhooks')
    .select('status, updated_at')
    .eq('provider', 'asaas')
    .eq('external_id', idempotencyKey)
    .maybeSingle()

  if (existing?.status === 'processed') {
    return { statusCode: 200, body: { received: true, status: 'already_processed' } }
  }

  if (existing?.status === 'processing' && existing.updated_at) {
    const lockAgeMs = Date.now() - Date.parse(existing.updated_at)
    if (!Number.isNaN(lockAgeMs) && lockAgeMs < 120_000) {
      return { statusCode: 200, body: { received: true, status: 'already_processing' } }
    }
  }

  const { error: upsertErr } = await admin.from('payment_webhooks').upsert(
    {
      external_id: idempotencyKey,
      provider: 'asaas',
      status: 'processing',
      event_type: event,
      raw_payload: rawBody as Json,
      access_request_id: payment?.externalReference && UUID_REGEX.test(payment.externalReference)
        ? payment.externalReference
        : null,
      signature_valid: true,
      ip_address: ipAddress,
      user_agent: userAgent,
    },
    { onConflict: 'provider,external_id' }
  )

  if (upsertErr) {
    log.error('[WEBHOOK_ASAAS] Failed to persist webhook lock', upsertErr as unknown as Error, { idempotencyKey })
    return { statusCode: 500, body: { error: 'Persistence failed' } }
  }

  const asaas = createAsaasClient()

  // =========================================================================
  // RAMO 1: CANCELAMENTO / INATIVAÇÃO DE ASSINATURA
  // =========================================================================
  if (isCancel) {
    let verifiedSub
    try {
      verifiedSub = await asaas.getSubscription(entityId)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      await markWebhook(admin, idempotencyKey, { status: 'failed', processing_error: msg })
      return { statusCode: 502, body: { error: 'Subscription verification failed' } }
    }

    const { salon } = await resolveTenantContextForAsaas(admin, asaas, {
      externalReference: verifiedSub.externalReference ?? subscription?.externalReference,
      subscriptionId: verifiedSub.id,
      customerId: verifiedSub.customer ?? subscription?.customer,
    })

    if (!salon) {
      await markWebhook(admin, idempotencyKey, {
        status: 'processed',
        processing_error: 'no_provisioned_salon',
        processed_at: new Date().toISOString(),
      })
      return { statusCode: 200, body: { received: true, status: 'no_provisioned_salon' } }
    }

    if (verifiedSub.status === 'ACTIVE' && !verifiedSub.deleted) {
      await markWebhook(admin, idempotencyKey, {
        status: 'processed',
        processing_error: 'subscription_still_active_at_source',
        processed_at: new Date().toISOString(),
      })
      return { statusCode: 200, body: { received: true, status: 'subscription_active_at_source' } }
    }

    if (isSupersededSubscriptionEvent(salon.asaas_subscription_id, verifiedSub.id)) {
      await markWebhook(admin, idempotencyKey, {
        status: 'processed',
        processing_error: 'superseded_subscription_ignored',
        processed_at: new Date().toISOString(),
      })
      return { statusCode: 200, body: { received: true, status: 'superseded_subscription_ignored' } }
    }

    await safeUpdateSalon(admin, salon.id, {
      status: 'suspended',
      deactivation_reason: 'Assinatura cancelada ou inativada no Asaas',
      subscription_status: 'cancelled',
      subscription_grace_until: null,
    })

    await writeAuditEvent(admin, {
      operation: 'SUBSCRIPTION_CANCELLED',
      salonId: salon.id,
      targetTable: 'salons',
      targetId: salon.id,
      metadata: { asaas_subscription_id: verifiedSub.id, event, event_id: eventId ?? null },
    })

    if (salon.email) {
      const html = await render(
        SalonStatusEmail({
          salonName: salon.name,
          ownerName: salon.owner_name || 'Responsável',
          status: 'suspended',
        })
      ).catch(() => '')
      if (html) {
        await sendEmailWithOutboxFallback(admin, {
          to: salon.email,
          subject: 'Assinatura Cancelada — Acesso Suspenso Temporariamente',
          html,
          tag: 'SubscriptionCancelled',
        })
      }
    }

    await markWebhook(admin, idempotencyKey, {
      status: 'processed',
      processing_error: null,
      processed_at: new Date().toISOString(),
    })
    return { statusCode: 200, body: { success: true, action: 'salon_suspended_cancelled', salonId: salon.id } }
  }

  // =========================================================================
  // RAMO 2: CONSULTAR PAGAMENTO NA FONTE (ZERO TRUST NO PAYLOAD)
  // =========================================================================
  let verifiedPayment
  try {
    verifiedPayment = await asaas.getPayment(entityId)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    await markWebhook(admin, idempotencyKey, { status: 'failed', processing_error: msg })
    return { statusCode: 502, body: { error: 'Payment verification failed' } }
  }

  const { salon, accessRequest, resolvedReference } = await resolveTenantContextForAsaas(admin, asaas, {
    externalReference: verifiedPayment.externalReference ?? payment?.externalReference,
    subscriptionId: verifiedPayment.subscription ?? payment?.subscription,
    paymentLinkId: verifiedPayment.paymentLink ?? payment?.paymentLink,
    customerId: verifiedPayment.customer ?? payment?.customer,
  })

  if (accessRequest) {
    await markWebhook(admin, idempotencyKey, { access_request_id: accessRequest.id })
  }

  if (!salon && !accessRequest) {
    await markWebhook(admin, idempotencyKey, {
      status: 'processed',
      processing_error: 'no_external_reference',
      processed_at: new Date().toISOString(),
    })
    return { statusCode: 200, body: { received: true, status: 'not_onboarding_payment' } }
  }

  // =========================================================================
  // RAMO 2A: INADIMPLÊNCIA (PAYMENT_OVERDUE) COM CARÊNCIA DE 3 DIAS
  // =========================================================================
  if (isOverdue) {
    if (!salon) {
      await markWebhook(admin, idempotencyKey, {
        status: 'processed',
        processing_error: 'no_provisioned_salon',
        processed_at: new Date().toISOString(),
      })
      return { statusCode: 200, body: { received: true, status: 'no_provisioned_salon' } }
    }

    if (PAID_STATUSES.has(verifiedPayment.status)) {
      await markWebhook(admin, idempotencyKey, {
        status: 'processed',
        processing_error: 'already_paid_at_source',
        processed_at: new Date().toISOString(),
      })
      return { statusCode: 200, body: { received: true, status: 'already_paid_at_source' } }
    }

    if (verifiedPayment.status !== 'OVERDUE') {
      await markWebhook(admin, idempotencyKey, {
        status: 'processed',
        processing_error: `status_changed:${verifiedPayment.status}`,
        processed_at: new Date().toISOString(),
      })
      return { statusCode: 200, body: { received: true, status: 'payment_not_overdue_at_source' } }
    }

    const graceUntil = computeOverdueGraceUntil(verifiedPayment.dueDate)

    await safeUpdateSalon(admin, salon.id, {
      subscription_status: 'overdue',
      subscription_grace_until: graceUntil,
      asaas_customer_id: verifiedPayment.customer ?? salon.asaas_customer_id,
      asaas_subscription_id: verifiedPayment.subscription ?? salon.asaas_subscription_id,
      asaas_payment_link_id: verifiedPayment.paymentLink ?? salon.asaas_payment_link_id,
    })

    await writeAuditEvent(admin, {
      operation: 'SUBSCRIPTION_OVERDUE',
      salonId: salon.id,
      targetTable: 'salons',
      targetId: salon.id,
      metadata: {
        payment_id: verifiedPayment.id,
        due_date: verifiedPayment.dueDate ?? null,
        grace_until: graceUntil,
        invoice_url: verifiedPayment.invoiceUrl ?? null,
      },
    })

    if (salon.email) {
      const html = await render(
        SalonStatusEmail({
          salonName: salon.name,
          ownerName: salon.owner_name || 'Responsável',
          status: 'overdue',
          paymentUrl: verifiedPayment.invoiceUrl,
        })
      ).catch(() => '')
      if (html) {
        await sendEmailWithOutboxFallback(admin, {
          to: salon.email,
          subject: 'Aviso: Fatura da Assinatura Poderosa Agenda em Aberto',
          html,
          tag: 'SubscriptionOverdue',
        })
      }
    }

    await markWebhook(admin, idempotencyKey, {
      status: 'processed',
      processing_error: null,
      processed_at: new Date().toISOString(),
    })

    return {
      statusCode: 200,
      body: { success: true, action: 'overdue_grace_started', salonId: salon.id, graceUntil },
    }
  }

  // =========================================================================
  // RAMO 2B: PAGAMENTO CONFIRMADO / RECEBIDO (PRIMEIRA PARCELA OU RENOVAÇÃO)
  // =========================================================================
  if (!PAID_STATUSES.has(verifiedPayment.status)) {
    const msg = `Payment not valid at source (status=${verifiedPayment.status}, ref=${resolvedReference})`
    await markWebhook(admin, idempotencyKey, { status: 'failed', processing_error: msg })
    log.warn('[WEBHOOK_ASAAS] ' + msg, { paymentId: entityId })
    return { statusCode: 200, body: { received: true, status: 'payment_not_valid' } }
  }

  if (
    accessRequest &&
    verifiedPayment.externalReference &&
    verifiedPayment.externalReference !== accessRequest.id &&
    (!salon || verifiedPayment.externalReference !== salon.id)
  ) {
    const msg = `External reference mismatch (expected=${accessRequest.id}, got=${verifiedPayment.externalReference})`
    await markWebhook(admin, idempotencyKey, { status: 'failed', processing_error: msg })
    return { statusCode: 200, body: { received: true, status: 'payment_not_valid' } }
  }

  const planType = resolvePlanType({
    requestPlanType: accessRequest?.plan_type,
    salonPlan: salon?.plan,
    amount: accessRequest?.payment_amount ?? verifiedPayment.value,
  })

  const expectedAmount =
    accessRequest && typeof accessRequest.payment_amount === 'number' && accessRequest.payment_amount > 0
      ? accessRequest.payment_amount
      : getPlanMinimumPrice(planType)

  if (Number(verifiedPayment.value || 0) + 0.05 < expectedAmount) {
    const mismatchMsg = `payment_amount_mismatch: got=${verifiedPayment.value}, expected>=${expectedAmount}`
    await markWebhook(admin, idempotencyKey, { status: 'failed', processing_error: mismatchMsg })
    if (accessRequest) {
      await markRequestFailure(admin, accessRequest.id, mismatchMsg)
    }
    log.securityEvent('Asaas payment amount mismatch', 'high', {
      paymentId: verifiedPayment.id,
      salonId: salon?.id ?? null,
      receivedValue: verifiedPayment.value,
      expectedAmount,
    })
    return { statusCode: 200, body: { received: true, status: 'payment_amount_mismatch' } }
  }

  // ── Caso 1: Salão já existe -> RENOVAÇÃO RECORRENTE / REATIVAÇÃO ─────────
  if (salon) {
    const wasSuspended = salon.status === 'suspended'
    const previousSubscriptionId = salon.asaas_subscription_id
    const isSubscriptionSwitch = isSupersededSubscriptionEvent(
      previousSubscriptionId,
      verifiedPayment.subscription
    )
    const nextExpiresAt = computeNextPlanExpiration(salon.plan_expires_at, planType)

    await safeUpdateSalon(admin, salon.id, {
      status: 'active',
      deactivation_reason: null,
      plan_expires_at: nextExpiresAt,
      subscription_status: 'active',
      subscription_grace_until: null,
      asaas_customer_id: verifiedPayment.customer ?? salon.asaas_customer_id,
      asaas_subscription_id: verifiedPayment.subscription ?? salon.asaas_subscription_id,
      asaas_payment_link_id: verifiedPayment.paymentLink ?? salon.asaas_payment_link_id,
    })

    // Troca de método/assinatura (ex: migrou de Pix para Cartão): cancela a assinatura anterior após gravar a nova
    if (isSubscriptionSwitch && previousSubscriptionId && verifiedPayment.subscription) {
      await asaas.cancelSubscription(previousSubscriptionId).catch((err) => {
        log.warn('[WEBHOOK_ASAAS] Failed to cancel superseded subscription', {
          previousSubscriptionId,
          newSubscriptionId: verifiedPayment.subscription,
          error: err instanceof Error ? err.message : String(err),
        })
      })

      if (verifiedPayment.paymentLink) {
        await asaas.deactivatePaymentLink(verifiedPayment.paymentLink).catch((err) => {
          log.warn('[WEBHOOK_ASAAS] Failed to deactivate switch payment link', {
            paymentLinkId: verifiedPayment.paymentLink,
            error: err instanceof Error ? err.message : String(err),
          })
        })
      }

      await writeAuditEvent(admin, {
        operation: 'SUBSCRIPTION_SWITCHED',
        salonId: salon.id,
        targetTable: 'salons',
        targetId: salon.id,
        metadata: {
          previous_subscription_id: previousSubscriptionId,
          new_subscription_id: verifiedPayment.subscription,
          billing_type: verifiedPayment.billingType,
          payment_id: verifiedPayment.id,
        },
      })
    }

    if (verifiedPayment.customer) {
      await asaas.enableCustomerWhatsAppNotifications(verifiedPayment.customer).catch((err) => {
        log.warn('[WEBHOOK_ASAAS] Non-blocking WhatsApp notification setup failure', {
          customerId: verifiedPayment.customer,
          error: err instanceof Error ? err.message : String(err),
        })
      })
    }

    await writeAuditEvent(admin, {
      operation: wasSuspended ? 'SUBSCRIPTION_REACTIVATED' : 'SUBSCRIPTION_RENEWED',
      salonId: salon.id,
      targetTable: 'salons',
      targetId: salon.id,
      metadata: {
        payment_id: verifiedPayment.id,
        asaas_subscription_id: verifiedPayment.subscription ?? null,
        plan_type: planType,
        plan_expires_at: nextExpiresAt,
        value: verifiedPayment.value,
      },
    })

    if (wasSuspended && salon.email) {
      const html = await render(
        SalonStatusEmail({
          salonName: salon.name,
          ownerName: salon.owner_name || 'Responsável',
          status: 'active',
        })
      ).catch(() => '')
      if (html) {
        await sendEmailWithOutboxFallback(admin, {
          to: salon.email,
          subject: 'Pagamento Confirmado — Sua conta está Ativa!',
          html,
          tag: 'SubscriptionReactivated',
        })
      }
    }

    await markWebhook(admin, idempotencyKey, {
      status: 'processed',
      processing_error: null,
      processed_at: new Date().toISOString(),
    })

    log.info('[WEBHOOK_ASAAS] Subscription renewed', {
      salonId: salon.id,
      paymentId: verifiedPayment.id,
      planExpiresAt: nextExpiresAt,
      reactivated: wasSuspended,
    })

    return {
      statusCode: 200,
      body: {
        success: true,
        action: wasSuspended ? 'reactivated' : 'renewed',
        salonId: salon.id,
        planExpiresAt: nextExpiresAt,
      },
    }
  }

  // ── Caso 2: Primeira parcela do Onboarding -> PROVISIONAR NOVO SALÃO ─────
  if (!accessRequest || !PROVISIONABLE.has(accessRequest.status)) {
    const statusLabel = accessRequest?.status ?? 'missing_request'
    await markWebhook(admin, idempotencyKey, {
      status: 'failed',
      processing_error: `invalid_state:${statusLabel}`,
    })
    return { statusCode: 200, body: { received: true, status: 'invalid_state' } }
  }

  const tempPassword = generateTemporaryPassword()
  let userId: string
  let createdNow = false

  {
    const { data, error } = await admin.auth.admin.createUser({
      email: accessRequest.email,
      password: tempPassword,
      email_confirm: true,
      user_metadata: { name: accessRequest.owner_name },
      app_metadata: { role: 'admin' },
    })

    if (data?.user) {
      userId = data.user.id
      createdNow = true
    } else {
      const existingId = await findAuthUserIdByEmail(admin, accessRequest.email).catch(() => null)
      if (!existingId) {
        const msg = `auth_create_failed: ${error?.message}`
        await markWebhook(admin, idempotencyKey, { status: 'failed', processing_error: msg })
        await markRequestFailure(admin, accessRequest.id, msg)
        return { statusCode: 500, body: { error: 'Auth provisioning failed' } }
      }
      userId = existingId
      const { error: pwErr } = await admin.auth.admin.updateUserById(userId, {
        password: tempPassword,
        email_confirm: true,
      })
      if (pwErr) {
        const msg = `auth_password_reset_failed: ${pwErr.message}`
        await markWebhook(admin, idempotencyKey, { status: 'failed', processing_error: msg })
        await markRequestFailure(admin, accessRequest.id, msg)
        return { statusCode: 500, body: { error: 'Auth provisioning failed' } }
      }
    }
  }

  const { data: rpcData, error: rpcError } = await admin.rpc('provision_tenant', {
    p_request_id: accessRequest.id,
    p_auth_user_id: userId,
    p_actor_id: userId,
    p_payment: {
      id: verifiedPayment.id,
      billingType: verifiedPayment.billingType,
      value: verifiedPayment.value,
      event,
      customer: verifiedPayment.customer,
      subscription: verifiedPayment.subscription,
      paymentLink: verifiedPayment.paymentLink,
    },
  })

  if (rpcError) {
    log.error('[WEBHOOK_ASAAS] provision_tenant failed', rpcError as unknown as Error, {
      requestId: accessRequest.id,
    })
    if (createdNow) {
      const { error: delErr } = await admin.auth.admin.deleteUser(userId)
      if (delErr) {
        log.error('[WEBHOOK_ASAAS] Rollback failed (orphan auth user)', delErr as unknown as Error, { userId })
      }
    }
    const msg = `provision_failed: ${rpcError.message}`
    await markWebhook(admin, idempotencyKey, { status: 'failed', processing_error: msg })
    await markRequestFailure(admin, accessRequest.id, msg)
    return { statusCode: 500, body: { error: 'Provisioning failed' } }
  }

  const result = rpcData as unknown as {
    salon_id?: string
    already_provisioned?: boolean
    plan_expires_at?: string
  }

  // Garante sincronização de plan_expires_at / colunas de assinatura mesmo antes da Migration 30
  if (result?.salon_id) {
    const initialExpires = result.plan_expires_at || computeNextPlanExpiration(null, planType)
    await safeUpdateSalon(admin, result.salon_id, {
      plan_expires_at: initialExpires,
      subscription_status: 'active',
      subscription_grace_until: null,
      asaas_customer_id: verifiedPayment.customer,
      asaas_subscription_id: verifiedPayment.subscription,
      asaas_payment_link_id: verifiedPayment.paymentLink ?? accessRequest.payment_reference,
    })
  }

  // Desativa o link irmão não utilizado (Pix ou Cartão) para impedir pagamento duplicado acidental
  const siblingLinkIds = getUnusedSiblingPaymentLinkIds(
    accessRequest.payment_reference,
    verifiedPayment.paymentLink
  )
  for (const siblingId of siblingLinkIds) {
    await asaas.deactivatePaymentLink(siblingId).catch((err) => {
      log.warn('[WEBHOOK_ASAAS] Failed to deactivate sibling payment link', {
        siblingId,
        error: err instanceof Error ? err.message : String(err),
      })
    })
  }

  // Garante notificações WhatsApp habilitadas para novos clientes no Asaas
  if (verifiedPayment.customer) {
    await asaas.enableCustomerWhatsAppNotifications(verifiedPayment.customer).catch((err) => {
      log.warn('[WEBHOOK_ASAAS] Non-blocking WhatsApp notification setup failure', {
        customerId: verifiedPayment.customer,
        error: err instanceof Error ? err.message : String(err),
      })
    })
  }

  if (!result?.already_provisioned) {
    const siteUrl = getNextPublicSiteUrl()
    try {
      const html = await render(
        WelcomeEmail({
          salonName: accessRequest.salon_name,
          ownerName: accessRequest.owner_name,
          loginUrl: `${siteUrl}/login`,
          temporaryPassword: tempPassword,
        })
      )
      await sendEmailWithOutboxFallback(admin, {
        to: accessRequest.email,
        subject: 'Bem-vindo(a) à Poderosa Agenda - Seu acesso foi liberado! 🎉',
        html,
        tag: 'Welcome',
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      await markRequestFailure(admin, accessRequest.id, `welcome_email_failed: ${msg}`)
    }
  }

  await markWebhook(admin, idempotencyKey, {
    status: 'processed',
    processing_error: null,
    processed_at: new Date().toISOString(),
  })

  log.info('[WEBHOOK_ASAAS] Provisioning completed', {
    requestId: accessRequest.id,
    salonId: result?.salon_id,
    asaasSubscriptionId: verifiedPayment.subscription,
  })

  return { statusCode: 200, body: { success: true, salonId: result?.salon_id } }
}
