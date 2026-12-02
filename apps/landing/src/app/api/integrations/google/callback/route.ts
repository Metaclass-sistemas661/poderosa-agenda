import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { GoogleCalendarClient } from '@/lib/integrations/calendar/google'
import { getCredentialsEncryptionKey, safeEqual, verifyOAuthState } from '@/lib/security/crypto'
import { validateTenantAccess } from '@/lib/auth/tenant'
import { log } from '@/lib/observability/logger'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const OAUTH_NONCE_COOKIE = 'gcal_oauth_nonce'

function redirectToIntegrations(request: Request, query: string): NextResponse {
  const response = NextResponse.redirect(new URL(`/salon/configuracoes?tab=integrations&${query}`, request.url))
  response.cookies.set({
    name: OAUTH_NONCE_COOKIE,
    value: '',
    maxAge: 0,
    path: '/api/integrations/google/callback',
  })
  return response
}

export async function GET(request: NextRequest) {
  const url = new URL(request.url)
  const code = url.searchParams.get('code')
  const state = url.searchParams.get('state')
  const error = url.searchParams.get('error')

  if (error) {
    log.error('Google OAuth Error', undefined, { error })
    return redirectToIntegrations(request, 'error=google_oauth_failed')
  }

  if (!code || !state) {
    return redirectToIntegrations(request, 'error=missing_params')
  }

  // 1. Verificar integridade criptográfica do state (anti-CSRF / anti-tamper)
  const parsedState = verifyOAuthState(state)
  const cookieNonce = request.cookies.get(OAUTH_NONCE_COOKIE)?.value || ''

  if (!parsedState || !cookieNonce || !safeEqual(cookieNonce, parsedState.nonce)) {
    log.securityEvent('Invalid or expired Google OAuth state/nonce', 'high')
    return redirectToIntegrations(request, 'error=invalid_oauth_state')
  }

  // 2. Verificar que a sessão atual pertence ao usuário que iniciou o fluxo e tem acesso ao tenant
  const supabase = createClient()
  const { data: { user }, error: userError } = await supabase.auth.getUser()

  if (userError || !user || user.id !== parsedState.userId) {
    log.securityEvent('Google OAuth callback session mismatch', 'high', {
      expectedUserId: parsedState.userId,
      actualUserId: user?.id,
    })
    return redirectToIntegrations(request, 'error=session_mismatch')
  }

  const hasAccess = await validateTenantAccess(parsedState.salonId)
  if (!hasAccess) {
    log.securityEvent('Unauthorized tenant access in Google OAuth callback', 'critical', {
      salonId: parsedState.salonId,
      userId: user.id,
    })
    return redirectToIntegrations(request, 'error=unauthorized_tenant')
  }

  try {
    const googleClient = new GoogleCalendarClient()
    const tokens = await googleClient.exchangeCodeForTokens(code)

    if (!tokens.refreshToken) {
      throw new Error('No refresh token provided by Google. Please disconnect and reconnect.')
    }

    const encryptionKey = getCredentialsEncryptionKey()
    const admin = createAdminClient()

    const { data: encryptedToken, error: rpcError } = await admin.rpc('encrypt_secret', {
      p_secret: tokens.refreshToken,
      p_key: encryptionKey,
    })

    if (rpcError || !encryptedToken) {
      throw rpcError || new Error('Failed to encrypt Google token')
    }

    const { error: upsertError } = await admin
      .from('integration_credentials')
      .upsert(
        {
          salon_id: parsedState.salonId,
          provider: 'google_calendar',
          credential_type: 'refresh_token',
          encrypted_token: encryptedToken,
        },
        { onConflict: 'salon_id, provider, credential_type' }
      )

    if (upsertError) throw upsertError

    await admin
      .from('salon_integrations')
      .update({ calendar_enabled: true })
      .eq('salon_id', parsedState.salonId)

    log.info('Google Calendar connected successfully', { salon_id: parsedState.salonId })
    return redirectToIntegrations(request, 'success=google_connected')
  } catch (err) {
    log.error('Failed to complete Google OAuth', err instanceof Error ? err : undefined, {
      salon_id: parsedState.salonId,
    })
    return redirectToIntegrations(request, 'error=google_connection_failed')
  }
}
