import { NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { resend, EMAIL_FROM } from '@/lib/resend'
import { safeEqual } from '@/lib/security/crypto'
import { log } from '@/lib/observability/logger'
import { isMissingDatabaseColumnError, OVERDUE_GRACE_DAYS } from '@/lib/subscriptions/asaas-lifecycle'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

function extractCronToken(request: Request): string {
  const authHeader = request.headers.get('authorization') || ''
  if (authHeader.startsWith('Bearer ')) {
    return authHeader.slice('Bearer '.length).trim()
  }
  return (request.headers.get('x-cron-secret') || '').trim()
}

/**
 * Suspende automaticamente salões inadimplentes cuja carência de pagamento expirou.
 */
async function enforceExpiredSubscriptionGrace(
  supabaseAdmin: ReturnType<typeof createAdminClient>
): Promise<number> {
  try {
    const nowIso = new Date().toISOString()
    const { data: overdueSalons, error } = await supabaseAdmin
      .from('salons')
      .select('id, name')
      .eq('status', 'active')
      .eq('subscription_status', 'overdue')
      .lt('subscription_grace_until', nowIso)
      .is('deleted_at', null)
      .limit(50)

    if (error) {
      // Silencioso caso a Migration 30 ainda não tenha sido aplicada
      if (!isMissingDatabaseColumnError(error)) {
        log.warn('[CRON] Failed to query overdue salons', { code: error.code, message: error.message })
      }
      return 0
    }

    if (!overdueSalons || overdueSalons.length === 0) return 0

    let suspended = 0
    for (const s of overdueSalons) {
      const { error: updErr } = await supabaseAdmin
        .from('salons')
        .update({
          status: 'suspended',
          deactivation_reason: `Inadimplência automática (carência de ${OVERDUE_GRACE_DAYS} dias expirada)`,
          updated_at: nowIso,
        })
        .eq('id', s.id)
        .eq('status', 'active')

      if (!updErr) {
        suspended++
        await supabaseAdmin.from('audit_logs').insert({
          operation: 'SUBSCRIPTION_SUSPENDED_OVERDUE',
          salon_id: s.id,
          target_table: 'salons',
          target_id: s.id,
          status: 'SUCCESS',
          metadata: { salon_name: s.name, grace_days: OVERDUE_GRACE_DAYS },
        })
      }
    }

    return suspended
  } catch (err) {
    log.warn('[CRON] Overdue grace sweep warning', {
      error: err instanceof Error ? err.message : String(err),
    })
    return 0
  }
}

export async function GET(request: Request) {
  const expectedSecret = process.env.CRON_SECRET || ''
  if (!expectedSecret) {
    log.error('[CRON] CRON_SECRET not configured on server', undefined, {})
    return NextResponse.json({ error: 'Server misconfigured' }, { status: 500 })
  }

  // Autenticação exclusivamente por header (evita vazamento de ?key= em logs de URL)
  const receivedSecret = extractCronToken(request)
  if (!receivedSecret || !safeEqual(receivedSecret, expectedSecret)) {
    log.securityEvent('Unauthorized access attempt to process-emails webhook', 'medium')
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  try {
    const supabaseAdmin = createAdminClient()
    const suspendedOverdueCount = await enforceExpiredSubscriptionGrace(supabaseAdmin)

    // 1. Reivindicação atômica via FOR UPDATE SKIP LOCKED (com fallback seguro caso RPC ainda não exista)
    let emails: Array<{
      id: string
      to_email: string
      subject: string
      html_body: string
      attempts: number
    }> = []
    let claimedAtomically = false

    const { data: claimed, error: claimError } = await supabaseAdmin.rpc('claim_pending_emails', {
      p_limit: 20,
    })

    if (!claimError && Array.isArray(claimed)) {
      emails = claimed
      claimedAtomically = true
    } else if (claimError && claimError.code !== '42883' && claimError.code !== 'PGRST202') {
      throw claimError
    } else {
      const { data: fallbackEmails, error: fetchError } = await supabaseAdmin
        .from('email_outbox')
        .select('id, to_email, subject, html_body, attempts')
        .eq('status', 'pending')
        .order('created_at', { ascending: true })
        .limit(20)

      if (fetchError) {
        throw fetchError
      }
      emails = fallbackEmails || []
    }

    if (emails.length === 0) {
      return NextResponse.json({
        message: 'No pending emails',
        processed: 0,
        sent: 0,
        failed: 0,
        suspendedOverdue: suspendedOverdueCount,
      })
    }

    let sentCount = 0
    let failedCount = 0

    // 2. Processar cada e-mail verificando explicitamente o retorno de erro do Resend SDK
    for (const email of emails) {
      try {
        const { error: sendError } = await resend.emails.send({
          from: EMAIL_FROM,
          to: email.to_email,
          subject: email.subject,
          html: email.html_body,
        })

        if (sendError) {
          throw new Error(sendError.message || 'Resend delivery error')
        }

        let updateQuery = supabaseAdmin
          .from('email_outbox')
          .update({
            status: 'sent',
            attempts: email.attempts + 1,
            last_error: null,
          })
          .eq('id', email.id)

        if (claimedAtomically) {
          updateQuery = updateQuery.eq('status', 'processing')
        } else {
          updateQuery = updateQuery.eq('status', 'pending').eq('attempts', email.attempts)
        }

        const { error: updateErr } = await updateQuery
        if (updateErr) {
          log.error('[CRON] Failed to mark email as sent', updateErr as unknown as Error, { emailId: email.id })
        }

        sentCount++
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Unknown error'
        log.error('[CRON] Failed to send email from outbox', err instanceof Error ? err : undefined, {
          emailId: email.id,
        })

        const newAttempts = email.attempts + 1
        const newStatus = newAttempts >= 3 ? 'failed' : 'pending'

        await supabaseAdmin
          .from('email_outbox')
          .update({
            status: newStatus,
            attempts: newAttempts,
            last_error: message.slice(0, 500),
          })
          .eq('id', email.id)

        failedCount++
      }
    }

    return NextResponse.json({
      message: 'Queue processed',
      processed: emails.length,
      sent: sentCount,
      failed: failedCount,
      suspendedOverdue: suspendedOverdueCount,
    })
  } catch (err) {
    log.error('[WEBHOOK] Fatal error processing email queue', err instanceof Error ? err : undefined)
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 })
  }
}

export async function POST(request: Request) {
  return GET(request)
}
