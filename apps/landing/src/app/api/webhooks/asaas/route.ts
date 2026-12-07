import { NextResponse } from 'next/server'
import { safeEqual } from '@/lib/security/crypto'
import { log } from '@/lib/observability/logger'
import { parseAsaasWebhookPayload } from '@/lib/subscriptions/asaas-lifecycle'
import { processAsaasWebhookEvent } from '@/lib/subscriptions/asaas-webhook-service'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function POST(req: Request) {
  // ── 1. Autenticação obrigatória em tempo constante ────────────────────────
  const expected = process.env.ASAAS_WEBHOOK_TOKEN || ''
  const received = req.headers.get('asaas-access-token') || ''

  if (!expected) {
    log.error('[WEBHOOK_ASAAS] ASAAS_WEBHOOK_TOKEN not configured on server', undefined, {})
    return NextResponse.json({ error: 'Server misconfigured' }, { status: 500 })
  }

  if (!received || !safeEqual(received, expected)) {
    log.warn('[WEBHOOK_ASAAS] Unauthorized', {
      reason: received ? 'token_mismatch' : 'token_missing',
      ip: req.headers.get('x-forwarded-for'),
    })
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  // ── 2. Validação estrita do payload ──────────────────────────────────────
  let rawBody: unknown
  try {
    rawBody = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }

  const parsedPayload = parseAsaasWebhookPayload(rawBody)
  if (!parsedPayload) {
    return NextResponse.json({ received: true, status: 'ignored_invalid_payload' })
  }

  log.info('[WEBHOOK_ASAAS] Received', {
    event: parsedPayload.event,
    eventId: parsedPayload.id ?? null,
    paymentId: parsedPayload.payment?.id ?? null,
    subscriptionId: parsedPayload.subscription?.id ?? parsedPayload.payment?.subscription ?? null,
  })

  // ── 3. Orquestração segura de ciclo de assinatura ─────────────────────────
  const result = await processAsaasWebhookEvent({
    payload: parsedPayload,
    rawBody,
    ipAddress: req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || null,
    userAgent: req.headers.get('user-agent'),
  })

  return NextResponse.json(result.body, { status: result.statusCode })
}
