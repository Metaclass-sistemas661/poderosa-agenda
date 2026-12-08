import { NextResponse } from 'next/server'
import { requireSalonOwnerOrAdmin } from '@/lib/auth/tenant'
import { AuthorizationError } from '@/lib/auth/authorization'
import { GoogleCalendarClient } from '@/lib/integrations/calendar/google'
import { generateSecureToken, signOAuthState } from '@/lib/security/crypto'
import { log } from '@/lib/observability/logger'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const OAUTH_NONCE_COOKIE = 'gcal_oauth_nonce'

export async function GET(request: Request) {
  const url = new URL(request.url)
  const requestedSalonId = url.searchParams.get('salonId') || undefined

  try {
    const tenant = await requireSalonOwnerOrAdmin(requestedSalonId)
    if (!tenant.salonId) {
      return NextResponse.json({ error: 'Salão não identificado para este usuário' }, { status: 400 })
    }

    const nonce = generateSecureToken('gcal_', 16)
    const state = signOAuthState({
      salonId: tenant.salonId,
      userId: tenant.userId,
      nonce,
      exp: Date.now() + 10 * 60 * 1000,
    })

    const googleClient = new GoogleCalendarClient()
    const authUrl = googleClient.getAuthUrl(state)

    const response = NextResponse.redirect(authUrl)
    response.cookies.set({
      name: OAUTH_NONCE_COOKIE,
      value: nonce,
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
      path: '/api/integrations/google/callback',
      maxAge: 600,
    })

    return response
  } catch (err) {
    if (err instanceof AuthorizationError) {
      return NextResponse.json({ error: err.message }, { status: err.statusCode })
    }
    log.error('Failed to initiate Google OAuth', err instanceof Error ? err : undefined)
    return NextResponse.redirect(new URL('/salon/configuracoes?tab=integrations&error=google_oauth_init_failed', request.url))
  }
}
