import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { safeEqual, sha256Hex } from '@/lib/security/crypto'
import { log } from '@/lib/observability/logger'
import { getClientIP, rateLimit } from '@/lib/rate-limit'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/

async function resolveSalonIdFromApiKey(token: string): Promise<string | null> {
  const admin = createAdminClient()
  const tokenHash = sha256Hex(token)

  // 1. Busca direta via SHA-256 armazenado em metadata.token_hash
  const { data: hashedCredential, error: hashError } = await admin
    .from('integration_credentials')
    .select('salon_id, metadata')
    .eq('credential_type', 'api_key')
    .contains('metadata', { token_hash: tokenHash })
    .limit(1)
    .maybeSingle()

  if (!hashError && hashedCredential?.salon_id) {
    return hashedCredential.salon_id
  }

  // 2. Fallback seguro apenas para credenciais antigas sem token_hash, se chave mestra estiver configurada
  const encryptionKey = process.env.CREDENTIALS_ENCRYPTION_KEY || process.env.ENCRYPTION_KEY
  if (!encryptionKey) {
    return null
  }

  const { data: legacyCredentials } = await admin
    .from('integration_credentials')
    .select('salon_id, encrypted_token, metadata')
    .eq('credential_type', 'api_key')
    .limit(50)

  if (!legacyCredentials || legacyCredentials.length === 0) {
    return null
  }

  for (const cred of legacyCredentials) {
    const meta = cred.metadata as Record<string, unknown> | null
    if (meta && typeof meta.token_hash === 'string') continue

    const { data: decrypted } = await admin.rpc('decrypt_secret', {
      p_encrypted: cred.encrypted_token,
      p_key: encryptionKey,
    })

    if (typeof decrypted === 'string' && decrypted.length > 0 && safeEqual(decrypted, token)) {
      return cred.salon_id
    }
  }

  return null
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
