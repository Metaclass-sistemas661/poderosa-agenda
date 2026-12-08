import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { safeEqual, sha256Hex } from '@/lib/security/crypto'
import { log } from '@/lib/observability/logger'
import { getClientIP, rateLimit } from '@/lib/rate-limit'
import { isSubscriptionGraceExpired } from '@/lib/subscriptions/asaas-lifecycle'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/

async function resolveSalonIdFromApiKey(token: string): Promise<string | null> {
  const admin = createAdminClient()
  const tokenHash = sha256Hex(token)

  // Busca exclusivamente via SHA-256 indexado em metadata.token_hash (elimina DoS por loop PGP)
  const { data: hashedCredential, error: hashError } = await admin
    .from('integration_credentials')
    .select('salon_id, expires_at, metadata')
    .eq('credential_type', 'api_key')
    .contains('metadata', { token_hash: tokenHash })
    .limit(1)
    .maybeSingle()

  if (hashError || !hashedCredential?.salon_id) {
    return null
  }

  const storedHash =
    hashedCredential.metadata &&
    typeof hashedCredential.metadata === 'object' &&
    !Array.isArray(hashedCredential.metadata)
      ? (hashedCredential.metadata as Record<string, unknown>).token_hash
      : null

  if (typeof storedHash !== 'string' || !safeEqual(storedHash, tokenHash)) {
    return null
  }

  if (hashedCredential.expires_at && Date.parse(hashedCredential.expires_at) <= Date.now()) {
    return null
  }

  return hashedCredential.salon_id
}

// Endpoint público autenticado via API Key por tenant para integração ERP
export async function GET(request: NextRequest) {
  const authHeader = request.headers.get('Authorization')
  const ip = getClientIP(request)

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return NextResponse.json({ error: 'Missing or invalid API Key' }, { status: 401 })
  }

  const token = authHeader.slice('Bearer '.length).trim()
  if (token.length < 16) {
    log.securityEvent('Malformed API Key attempt', 'low', { ip })
    return NextResponse.json({ error: 'Invalid API Key' }, { status: 401 })
  }

  // Rate limit por IP antes da consulta pesada
  try {
    await rateLimit(`api_appointments_ip_${ip}`, 120, 60)
  } catch {
    return NextResponse.json({ error: 'Too Many Requests' }, { status: 429 })
  }

  const salonId = await resolveSalonIdFromApiKey(token)
  if (!salonId) {
    log.securityEvent('Invalid API Key attempt', 'medium', { ip })
    return NextResponse.json({ error: 'Invalid API Key' }, { status: 401 })
  }

  // Rate limit por salão autenticado
  try {
    await rateLimit(`api_appointments_${salonId}`, 100, 60)
  } catch {
    return NextResponse.json({ error: 'Too Many Requests' }, { status: 429 })
  }

  const { searchParams } = new URL(request.url)
  const dateStr = searchParams.get('date')

  if (dateStr) {
    if (!ISO_DATE_REGEX.test(dateStr) || Number.isNaN(Date.parse(`${dateStr}T00:00:00Z`))) {
      return NextResponse.json(
        { error: 'Parâmetro date inválido. Use o formato YYYY-MM-DD.' },
        { status: 400 }
      )
    }
  }

  const admin = createAdminClient()

  // Verifica status de ciclo de vida e assinatura do salão (SEC-05)
  const { data: salon, error: salonError } = await admin
    .from('salons')
    .select('id, status, deleted_at, subscription_status, subscription_grace_until')
    .eq('id', salonId)
    .maybeSingle()

  if (
    salonError ||
    !salon ||
    Boolean(salon.deleted_at) ||
    salon.status !== 'active' ||
    isSubscriptionGraceExpired(salon.subscription_status, salon.subscription_grace_until)
  ) {
    log.securityEvent('Blocked API v1 access for suspended or overdue salon', 'medium', {
      salonId,
      ip,
    })
    return NextResponse.json(
      { error: 'Salon account is inactive, suspended, or overdue' },
      { status: 403 }
    )
  }

  let query = admin
    .from('appointments')
    .select(
      'id, appointment_date, status, client:clients(name, phone), professional:professionals(name), service:services(name, price)'
    )
    .eq('salon_id', salonId)

  if (dateStr) {
    query = query
      .gte('appointment_date', `${dateStr}T00:00:00Z`)
      .lte('appointment_date', `${dateStr}T23:59:59Z`)
  } else {
    query = query.gte('appointment_date', new Date().toISOString())
  }

  const { data: appointments, error } = await query
    .order('appointment_date', { ascending: true })
    .limit(50)

  if (error) {
    log.error('API /v1/appointments failed', new Error(error.message), { salonId })
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 })
  }

  return NextResponse.json({
    data: appointments || [],
    meta: { count: appointments?.length || 0 },
  })
}
