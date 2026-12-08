/**
 * Next.js Middleware - Security & Authentication
 * 
 * This middleware handles:
 * - Rate limiting for auth and API endpoints
 * - Authentication verification for protected routes
 * - Authorization (role-based access control) for admin routes
 * - Security headers application
 * 
 * @security P1-AUTH-001 - Fixed: Added explicit superadmin check for /admin/* routes
 */

import { NextResponse } from 'next/server'
import type { NextRequest } from 'next/server'
import { updateSession } from '@/lib/supabase/middleware'
import { rateLimitMiddleware, RATE_LIMIT_PRESETS } from '@/lib/rate-limit'
import { applySecurityHeadersToResponse } from '@/lib/security/headers'
import { isSubscriptionGraceExpired } from '@/lib/subscriptions/asaas-lifecycle'

// Protected routes configuration
const PROTECTED_ROUTES = {
  '/salon': {
    requireAuth: true,
    redirectTo: '/login',
  },
  '/admin': {
    requireAuth: true,
    requireSuperadmin: true,
    redirectTo: '/login',
    unauthorizedRedirect: '/salon/dashboard', // Non-superadmin users go here
  },
} as const

/**
 * Admin user role from database
 */
interface AdminUserRole {
  role: string
}

export async function middleware(request: NextRequest) {
  const pathname = request.nextUrl.pathname
  const requestId = crypto.randomUUID()

  // ========================================================================
  // RATE LIMITING — Applied BEFORE authentication
  // ========================================================================

  // Rate limit for all Next.js Server Actions (POST with Next-Action header)
  const isServerAction = request.method === 'POST' && request.headers.has('next-action')
  if (isServerAction) {
    const preset =
      pathname === '/login' ||
      pathname === '/cadastro' ||
      pathname === '/esqueci-senha' ||
      pathname === '/redefinir-senha'
        ? RATE_LIMIT_PRESETS.AUTH
        : RATE_LIMIT_PRESETS.MUTATIONS
    const rateLimitResult = rateLimitMiddleware(request, preset)
    if (rateLimitResult) {
      return applySecurityHeadersToResponse(rateLimitResult, { requestId })
    }
  }

  // Rate limit for login/auth pages (POST brute-force & GET automated scraping protection)
  if (
    pathname === '/login' ||
    pathname === '/cadastro' ||
    pathname === '/esqueci-senha' ||
    pathname === '/redefinir-senha'
  ) {
    const preset = request.method === 'POST' ? RATE_LIMIT_PRESETS.AUTH : RATE_LIMIT_PRESETS.SEARCH
    const rateLimitResult = rateLimitMiddleware(request, preset)
    if (rateLimitResult) {
      return applySecurityHeadersToResponse(rateLimitResult, { requestId })
    }
  }

  // Rate limit for API endpoints
  if (pathname.startsWith('/api/')) {
    const rateLimitResult = rateLimitMiddleware(request, RATE_LIMIT_PRESETS.API)
    if (rateLimitResult) {
      return applySecurityHeadersToResponse(rateLimitResult, { requestId })
    }
  }

  // Rate limit for protected routes (100 req/min per IP)
  if (pathname.startsWith('/salon') || pathname.startsWith('/admin') || pathname.startsWith('/dashboard')) {
    const rateLimitResult = rateLimitMiddleware(request, RATE_LIMIT_PRESETS.API)
    if (rateLimitResult) {
      return applySecurityHeadersToResponse(rateLimitResult, { requestId })
    }
  }

  // ========================================================================
  // AUTHENTICATION — Protected routes require session
  // ========================================================================

  const isProtectedSalon = pathname.startsWith('/salon')
  const isProtectedAdmin = pathname.startsWith('/admin')
  const isProtectedDashboard = pathname.startsWith('/dashboard')

  if (!isProtectedSalon && !isProtectedAdmin && !isProtectedDashboard) {
    return applySecurityHeadersToResponse(NextResponse.next(), { requestId })
  }

  // Get the user session and Supabase client
  const { response, user, error, supabase } = await updateSession(request)

  // If no user or error, redirect to login
  if (!user || error) {
    const loginUrl = new URL('/login', request.url)
    loginUrl.searchParams.set('redirectTo', pathname)
    return applySecurityHeadersToResponse(NextResponse.redirect(loginUrl), { requestId })
  }

  // ========================================================================
  // AUTHORIZATION — Admin routes require superadmin role
  // P1-AUTH-001: This check is REQUIRED - RLS protects DATA, not ROUTES
  // ========================================================================

  if (isProtectedAdmin || isProtectedDashboard) {
    // Query admin_users to verify role
    const { data: adminUser, error: adminError } = await supabase
      .from('admin_users')
      .select('role, salon_id')
      .eq('user_id', user.id)
      .single()

    if (adminError || !adminUser) {
      const loginUrl = new URL('/login', request.url)
      loginUrl.searchParams.set('error', 'no_access')
      return applySecurityHeadersToResponse(NextResponse.redirect(loginUrl), { requestId })
    }

    const typedUser = adminUser as { role: string; salon_id: string | null }

    if (isProtectedDashboard) {
      const target = typedUser.role === 'superadmin' && !typedUser.salon_id
        ? '/admin'
        : '/salon/dashboard'
      return applySecurityHeadersToResponse(
        NextResponse.redirect(new URL(target, request.url)),
        { requestId }
      )
    }

    // SECURITY: Only superadmin can access /admin/* routes
    if (typedUser.role !== 'superadmin') {
      const dashboardUrl = new URL(PROTECTED_ROUTES['/admin'].unauthorizedRedirect, request.url)
      return applySecurityHeadersToResponse(NextResponse.redirect(dashboardUrl), { requestId })
    }
  }

  // ========================================================================
  // SALON ROUTES — Verify user has valid active tenant (salon assignment)
  // ========================================================================

  if (isProtectedSalon) {
    // Query admin_users to verify user has a salon assignment
    const { data: adminUser, error: adminError } = await supabase
      .from('admin_users')
      .select('role, salon_id')
      .eq('user_id', user.id)
      .single()

    if (adminError || !adminUser) {
      const loginUrl = new URL('/login', request.url)
      loginUrl.searchParams.set('error', 'no_access')
      return applySecurityHeadersToResponse(NextResponse.redirect(loginUrl), { requestId })
    }

    const typedAdminUser = adminUser as { role: string; salon_id: string | null }

    // Superadmin without impersonated/assigned salon belongs in /admin
    if (typedAdminUser.role === 'superadmin') {
      if (!typedAdminUser.salon_id) {
        return applySecurityHeadersToResponse(
          NextResponse.redirect(new URL('/admin', request.url)),
          { requestId }
        )
      }

      // Enforce 2-hour TTL on Super Admin Support Mode sessions
      const supportCookie = request.cookies.get('pa_support_exp')?.value || ''
      const [cookieSalonId, cookieExpStr] = supportCookie.split('.')
      const cookieExpMs = Number(cookieExpStr)
      if (
        !cookieSalonId ||
        cookieSalonId !== typedAdminUser.salon_id ||
        !Number.isFinite(cookieExpMs) ||
        Date.now() > cookieExpMs
      ) {
        const expiredRedirect = NextResponse.redirect(
          new URL('/admin/saloes?supportExpired=1', request.url)
        )
        expiredRedirect.cookies.set({
          name: 'pa_support_exp',
          value: '',
          maxAge: 0,
          path: '/',
        })
        return applySecurityHeadersToResponse(expiredRedirect, { requestId })
      }
    }

    // Maintenance mode check (only for non-superadmins)
    if (typedAdminUser.role !== 'superadmin') {
      const { data: settings } = await supabase
        .from('system_settings')
        .select('maintenance_mode')
        .limit(1)
        .single()

      if (settings?.maintenance_mode) {
        return applySecurityHeadersToResponse(
          NextResponse.redirect(new URL('/manutencao', request.url)),
          { requestId }
        )
      }
    }

    // Regular users must have a salon_id assigned
    if (!typedAdminUser.salon_id) {
      const loginUrl = new URL('/login', request.url)
      loginUrl.searchParams.set('error', 'no_salon')
      return applySecurityHeadersToResponse(NextResponse.redirect(loginUrl), { requestId })
    }

    // Verify salon status, soft-delete & expired overdue grace period (skip blocking when already on /salon/bloqueado)
    if (typedAdminUser.role !== 'superadmin') {
      const { data: salon } = await supabase
        .from('salons')
        .select('*')
        .eq('id', typedAdminUser.salon_id)
        .single()

      const salonRecord = salon as {
        status?: string | null
        deleted_at?: string | null
        subscription_status?: string | null
        subscription_grace_until?: string | null
      } | null

      const graceExpired = isSubscriptionGraceExpired(
        salonRecord?.subscription_status,
        salonRecord?.subscription_grace_until
      )

      const isBlockedPage = pathname.startsWith('/salon/bloqueado')
      const isSalonBlocked =
        !salonRecord ||
        Boolean(salonRecord.deleted_at) ||
        salonRecord.status === 'inactive' ||
        salonRecord.status === 'suspended' ||
        graceExpired

      if (isSalonBlocked && !isBlockedPage) {
        const blockedUrl = new URL('/salon/bloqueado', request.url)
        const reason = graceExpired
          ? 'PAYMENT_OVERDUE'
          : salonRecord?.status === 'suspended'
          ? 'suspended'
          : 'inactive'
        blockedUrl.searchParams.set('reason', reason)
        return applySecurityHeadersToResponse(NextResponse.redirect(blockedUrl), { requestId })
      }

      if (!isSalonBlocked && isBlockedPage) {
        return applySecurityHeadersToResponse(
          NextResponse.redirect(new URL('/salon/dashboard', request.url)),
          { requestId }
        )
      }
    }
  }

  // ========================================================================
  // RESPONSE — Apply security headers
  // ========================================================================

  applySecurityHeadersToResponse(response, { requestId })

  return response
}

export const config = {
  matcher: [
    /*
     * Match all request paths except for the ones starting with:
     * - _next/static (static files)
     * - _next/image (image optimization files)
     * - favicon.ico (favicon file)
     * - static media and font assets
     */
    '/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp|avif|ico|woff2?|ttf|mp4|webm|mp3|wav)$).*)',
  ],
}