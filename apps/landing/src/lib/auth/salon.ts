/**
 * Centralized Salon Utilities
 * 
 * Consolidates duplicate loadSalonId() functions across the codebase.
 * Provides type-safe, consistent access to salon context.
 */

import { createClient } from '@/lib/supabase/server'
import { isSubscriptionGraceExpired } from '@/lib/subscriptions/asaas-lifecycle'
import { redirect } from 'next/navigation'
import { cache } from 'react'

export interface SalonContext {
    userId: string
    salonId: string
    role: string
    email: string
}

/**
 * Get salon_id for the current authenticated user
 * 
 * @throws Redirects to /login if user is not authenticated or has no salon
 * @returns salon_id string
 * 
 * @example
 * ```typescript
 * const salonId = await getSalonId()
 * const clients = await getClients(salonId)
 * ```
 */
export const getSalonId = cache(async (): Promise<string> => {
    const context = await getSalonContext()
    return context.salonId
})

/**
 * Get full salon context including user info
 * 
 * @throws Redirects to /login if user is not authenticated or has no salon
 * @returns SalonContext object with userId, salonId, role, email
 * 
 * @example
 * ```typescript
 * const context = await getSalonContext()
 * if (context.role === 'admin') {
 *   // Admin-only logic
 * }
 * ```
 */
export const getSalonContext = cache(async (): Promise<SalonContext> => {
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()

    if (!user) {
        redirect('/login')
    }

    const { data: adminUser, error } = await supabase
        .from('admin_users')
        .select('salon_id, role, email, must_change_password, salons:salon_id(name, status, deleted_at, subscription_status, subscription_grace_until)')
        .eq('user_id', user.id)
        .single()

    if (error || !adminUser?.salon_id) {
        redirect('/login')
    }

    const rawAdmin = adminUser as Record<string, unknown>
    const salon =
        rawAdmin.salons && typeof rawAdmin.salons === 'object' && !Array.isArray(rawAdmin.salons)
            ? (rawAdmin.salons as {
                  name?: string
                  status?: string | null
                  deleted_at?: string | null
                  subscription_status?: string | null
                  subscription_grace_until?: string | null
              })
            : null

    const graceExpired = isSubscriptionGraceExpired(
        salon?.subscription_status,
        salon?.subscription_grace_until
    )

    if (
        adminUser.role !== 'superadmin' &&
        (!salon ||
            Boolean(salon.deleted_at) ||
            salon.status === 'inactive' ||
            salon.status === 'suspended' ||
            graceExpired)
    ) {
        const reason = !salon || salon.deleted_at
            ? 'SALON_DELETED'
            : graceExpired
            ? 'PAYMENT_OVERDUE'
            : salon.status === 'inactive'
            ? 'SALON_INACTIVE'
            : 'SALON_SUSPENDED'
        redirect(`/salon/bloqueado?reason=${reason}&salon=${encodeURIComponent(salon?.name || '')}`)
    }

    return {
        userId: user.id,
        salonId: adminUser.salon_id,
        role: adminUser.role,
        email: adminUser.email,
    }
})

/**
 * Verify if user has access to a specific salon
 * 
 * @param salonId - Salon ID to check access for
 * @returns true if user has access, false otherwise
 * 
 * @example
 * ```typescript
 * const hasAccess = await verifySalonAccess(salonId)
 * if (!hasAccess) {
 *   throw new UnauthorizedError()
 * }
 * ```
 */
export async function verifySalonAccess(salonId: string): Promise<boolean> {
    try {
        const userSalonId = await getSalonId()
        return userSalonId === salonId
    } catch {
        return false
    }
}

/**
 * Get salon details
 * 
 * @param salonId - Optional salon ID (defaults to current user's salon)
 * @returns Salon data or null
 */
export async function getSalonDetails(salonId?: string) {
    const supabase = await createClient()
    const userSalonId = await getSalonId()
    const targetSalonId = salonId || userSalonId
    if (targetSalonId !== userSalonId) {
        return null
    }

    const { data, error } = await supabase
        .from('salons')
        .select('*')
        .eq('id', targetSalonId)
        .single()

    if (error) return null
    return data
}