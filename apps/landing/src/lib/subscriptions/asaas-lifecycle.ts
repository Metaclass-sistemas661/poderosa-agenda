import { z } from 'zod'

export type SubscriptionPlanType = 'monthly' | 'annual'
export type SubscriptionCycle = 'MONTHLY' | 'YEARLY'
export type CheckoutBillingType = 'PIX' | 'CREDIT_CARD'

export const PLAN_PRICING = {
  monthly: {
    amount: 49.9,
    cycle: 'MONTHLY' as SubscriptionCycle,
    months: 1,
    title: 'Assinatura Poderosa Agenda (Mensal)',
  },
  annual: {
    amount: 478.8,
    cycle: 'YEARLY' as SubscriptionCycle,
    months: 12,
    title: 'Assinatura Poderosa Agenda (Anual)',
  },
} as const

export const OVERDUE_GRACE_DAYS = 3

export const PAID_EVENTS = new Set(['PAYMENT_RECEIVED', 'PAYMENT_CONFIRMED'])
export const PAID_STATUSES = new Set(['RECEIVED', 'CONFIRMED', 'RECEIVED_IN_CASH'])
export const OVERDUE_EVENTS = new Set(['PAYMENT_OVERDUE'])
export const CANCELLATION_EVENTS = new Set(['SUBSCRIPTION_INACTIVATED', 'SUBSCRIPTION_DELETED'])
export const ASAAS_WHATSAPP_NOTIFICATION_EVENTS = new Set([
  'PAYMENT_CREATED',
  'PAYMENT_UPDATED',
  'PAYMENT_DUEDATE_WARNING',
  'PAYMENT_RECEIVED',
  'PAYMENT_OVERDUE',
])

const asaasPaymentObjectSchema = z.object({
  id: z.string().min(1),
  customer: z.string().nullable().optional(),
  subscription: z.string().nullable().optional(),
  paymentLink: z.string().nullable().optional(),
  externalReference: z.string().nullable().optional(),
  status: z.string().nullable().optional(),
  value: z.coerce.number().nullable().optional(),
  dueDate: z.string().nullable().optional(),
  billingType: z.string().nullable().optional(),
  invoiceUrl: z.string().nullable().optional(),
})

const asaasSubscriptionObjectSchema = z.object({
  id: z.string().min(1),
  customer: z.string().nullable().optional(),
  externalReference: z.string().nullable().optional(),
  status: z.string().nullable().optional(),
  cycle: z.string().nullable().optional(),
  value: z.coerce.number().nullable().optional(),
  nextDueDate: z.string().nullable().optional(),
  deleted: z.boolean().nullable().optional(),
})

export const asaasWebhookPayloadSchema = z.object({
  id: z.string().nullable().optional(),
  event: z.string().min(1),
  payment: asaasPaymentObjectSchema.nullable().optional(),
  subscription: asaasSubscriptionObjectSchema.nullable().optional(),
})

export type AsaasWebhookPayload = z.infer<typeof asaasWebhookPayloadSchema>

/**
 * Normaliza o token do Asaas removendo aspas acidentais e garantindo o prefixo '$'.
 */
export function normalizeAsaasAccessToken(raw: string | undefined | null): string {
  if (!raw) return ''
  let clean = raw.trim()
  if (
    (clean.startsWith('"') && clean.endsWith('"')) ||
    (clean.startsWith("'") && clean.endsWith("'"))
  ) {
    clean = clean.slice(1, -1).trim()
  }
  if (!clean) return ''
  return clean.startsWith('$') ? clean : `$${clean}`
}

/**
 * Resolve a URL base oficial do Asaas respeitando ASAAS_API_URL e fallback por ambiente.
 */
export function getAsaasApiBaseUrl(): string {
  const configured = process.env.ASAAS_API_URL?.trim()
  if (configured) {
    return configured.replace(/\/+$/, '')
  }
  return process.env.NODE_ENV === 'production'
    ? 'https://api.asaas.com/v3'
    : 'https://sandbox.asaas.com/api/v3'
}

/**
 * Infere o tipo de ciclo do plano ('monthly' | 'annual') a partir dos registros ou valor pago.
 */
export function resolvePlanType(options: {
  requestPlanType?: string | null
  salonPlan?: string | null
  amount?: number | null
}): SubscriptionPlanType {
  if (options.requestPlanType === 'annual') return 'annual'
  if (options.requestPlanType === 'monthly') return 'monthly'
  if (options.salonPlan === 'pro' || options.salonPlan === 'enterprise') return 'annual'
  if (typeof options.amount === 'number' && Number.isFinite(options.amount) && options.amount >= 400) {
    return 'annual'
  }
  return 'monthly'
}

export function getPlanMinimumPrice(planType: SubscriptionPlanType): number {
  return PLAN_PRICING[planType].amount
}

/**
 * Soma meses em UTC mantendo o dia-alvo com clamp no último dia do mês destino (ex: 31/01 -> 28/02).
 */
export function addMonthsCalendarUTC(baseDate: Date, monthsToAdd: number): Date {
  const year = baseDate.getUTCFullYear()
  const month = baseDate.getUTCMonth() + monthsToAdd
  const day = baseDate.getUTCDate()

  const targetFirst = new Date(Date.UTC(year, month, 1, 0, 0, 0, 0))
  const lastDayOfTargetMonth = new Date(
    Date.UTC(targetFirst.getUTCFullYear(), targetFirst.getUTCMonth() + 1, 0)
  ).getUTCDate()

  return new Date(
    Date.UTC(
      targetFirst.getUTCFullYear(),
      targetFirst.getUTCMonth(),
      Math.min(day, lastDayOfTargetMonth),
      baseDate.getUTCHours(),
      baseDate.getUTCMinutes(),
      baseDate.getUTCSeconds(),
      baseDate.getUTCMilliseconds()
    )
  )
}

/**
 * Estende a validade da assinatura a partir do maior instante entre o vencimento atual e agora.
 */
export function computeNextPlanExpiration(
  currentExpiresAt: string | null | undefined,
  planType: SubscriptionPlanType,
  referenceNow: Date = new Date()
): string {
  const parsedExisting = currentExpiresAt ? Date.parse(currentExpiresAt) : Number.NaN
  const anchor =
    !Number.isNaN(parsedExisting) && parsedExisting > referenceNow.getTime()
      ? new Date(parsedExisting)
      : referenceNow

  return addMonthsCalendarUTC(anchor, PLAN_PRICING[planType].months).toISOString()
}

/**
 * Calcula a data limite de carência (fim do dia BRT no vencimento + N dias de tolerância).
 */
export function computeOverdueGraceUntil(
  dueDate: string | null | undefined,
  referenceNow: Date = new Date(),
  graceDays: number = OVERDUE_GRACE_DAYS
): string {
  let anchorMs = referenceNow.getTime()
  if (dueDate && /^\d{4}-\d{2}-\d{2}/.test(dueDate.trim())) {
    const datePart = dueDate.trim().slice(0, 10)
    const parsedDueEndBrt = Date.parse(`${datePart}T23:59:59-03:00`)
    if (!Number.isNaN(parsedDueEndBrt) && parsedDueEndBrt > anchorMs) {
      anchorMs = parsedDueEndBrt
    }
  }
  return new Date(anchorMs + graceDays * 86_400_000).toISOString()
}

/**
 * Indica se o prazo de carência por inadimplência já expirou.
 */
export function isSubscriptionGraceExpired(
  subscriptionStatus: string | null | undefined,
  graceUntil: string | null | undefined,
  now: Date = new Date()
): boolean {
  if (subscriptionStatus !== 'overdue' || !graceUntil) return false
  const graceMs = Date.parse(graceUntil)
  if (Number.isNaN(graceMs)) return false
  return now.getTime() > graceMs
}

/**
 * Gera chave idempotente segura para payment_webhooks:
 * - Eventos pagos compartilham o ID do pagamento (pay_...) para evitar extensão dupla em CONFIRMED + RECEIVED.
 * - Eventos de atraso/cancelamento incluem o nome do evento para nunca bloquear um PAYMENT_RECEIVED posterior.
 */
export function buildWebhookIdempotencyKey(event: string, entityId: string): string {
  if (PAID_EVENTS.has(event)) {
    return entityId
  }
  return `${event}:${entityId}`
}

export function parseAsaasWebhookPayload(raw: unknown): AsaasWebhookPayload | null {
  const parsed = asaasWebhookPayloadSchema.safeParse(raw)
  return parsed.success ? parsed.data : null
}

/**
 * Extrai IDs individuais de links de pagamento armazenados (separados por vírgula).
 */
export function parsePaymentReferenceIds(raw: string | null | undefined): string[] {
  if (!raw) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const part of raw.split(',')) {
    const trimmed = part.trim()
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed)
      result.push(trimmed)
    }
  }
  return result
}

/**
 * Retorna os IDs de links irmãos não utilizados quando um dos links (Pix ou Cartão) é pago.
 */
export function getUnusedSiblingPaymentLinkIds(
  rawPaymentReference: string | null | undefined,
  paidPaymentLinkId: string | null | undefined
): string[] {
  const paidId = paidPaymentLinkId?.trim()
  if (!paidId) return []
  return parsePaymentReferenceIds(rawPaymentReference).filter((id) => id !== paidId)
}

/**
 * Identifica erro de coluna ainda inexistente tanto no PostgreSQL direto (42703)
 * quanto no cache REST do PostgREST (PGRST204), protegendo rollouts antes de migrations SQL.
 */
export function isMissingDatabaseColumnError(
  err: { code?: string; message?: string } | null | undefined
): boolean {
  if (!err) return false
  if (err.code === '42703' || err.code === 'PGRST204') return true
  const msg = err.message ?? ''
  return msg.includes('does not exist') || msg.includes('schema cache')
}

/**
 * Indica se o cancelamento recebido pertence a uma assinatura antiga já substituída
 * por uma nova assinatura ativa (ex: troca de Pix para Cartão sem suspensão indevida).
 */
export function isSupersededSubscriptionEvent(
  currentSubscriptionId: string | null | undefined,
  incomingSubscriptionId: string | null | undefined
): boolean {
  const currentId = currentSubscriptionId?.trim()
  const incomingId = incomingSubscriptionId?.trim()
  if (!currentId || !incomingId) return false
  return currentId !== incomingId
}
