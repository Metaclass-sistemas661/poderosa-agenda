import 'server-only'

import { createClient } from '@/lib/supabase/server'
import { AuthorizationError, type UserRole } from './authorization'
import type { Database } from '@/lib/database.types'
import { isSubscriptionGraceExpired } from '@/lib/subscriptions/asaas-lifecycle'

type SupabaseClient = ReturnType<typeof createClient>

const VALID_ROLES = new Set<UserRole>([
  'superadmin',
  'owner',
  'admin',
  'manager',
  'support',
  'viewer',
  'professional',
  'receptionist',
  'employee',
])

const SALON_ADMIN_ROLES = new Set<UserRole>(['superadmin', 'owner', 'admin', 'manager'])

export interface TenantContext {
  salonId: string
  salonName: string
  userId: string
  userRole: UserRole
  userName: string
  userEmail: string
}

interface AdminUserData {
  id: string
  user_id: string
  salon_id: string | null
  role: string
  name: string
  email: string
  salons: {
    id: string
    name: string
    status?: string
    deleted_at?: string | null
    subscription_status?: string | null
    subscription_grace_until?: string | null
  } | null
}

/**
 * Resolves the trusted tenant context exclusively from the server-side authenticated session.
 * Never trusts client-supplied tenant IDs or roles.
 */
export async function getTrustedTenantContext(): Promise<TenantContext> {
  const supabase = createClient()
  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser()

  if (authError || !user) {
    throw new AuthorizationError('User not authenticated', 'UNAUTHENTICATED')
  }

  const { data, error: adminError } = await supabase
    .from('admin_users')
    .select(
      `
        id,
        user_id,
        salon_id,
        role,
        name,
        email,
        salons:salon_id (
          *
        )
      `
    )
    .eq('user_id', user.id)
    .single()

  if (adminError || !data) {
    throw new AuthorizationError('User has no tenant access', 'NO_TENANT')
  }

  const adminUser: AdminUserData = {
    id: data.id,
    user_id: data.user_id,
    salon_id: data.salon_id,
    role: data.role,
    name: data.name,
    email: data.email,
    salons:
      data.salons && typeof data.salons === 'object' && !Array.isArray(data.salons)
        ? (data.salons as AdminUserData['salons'])
        : null,
  }

  if (!VALID_ROLES.has(adminUser.role as UserRole)) {
    throw new AuthorizationError('Invalid user role assigned', 'FORBIDDEN')
  }

  const userRole = adminUser.role as UserRole

  if (!adminUser.salon_id && userRole !== 'superadmin') {
    throw new AuthorizationError('User has no assigned salon', 'NO_SALON')
  }

  if (
    userRole !== 'superadmin' &&
    ((adminUser.salons?.status && adminUser.salons.status !== 'active') ||
      isSubscriptionGraceExpired(
        adminUser.salons?.subscription_status,
        adminUser.salons?.subscription_grace_until
      ))
  ) {
    throw new AuthorizationError('Salon is inactive or suspended', 'SALON_BLOCKED')
  }

  return {
    salonId: adminUser.salon_id || '',
    salonName: adminUser.salons?.name || '',
    userId: adminUser.user_id,
    userRole,
    userName: adminUser.name,
    userEmail: adminUser.email,
  }
}

export async function getTrustedSalonId(): Promise<string> {
  const context = await getTrustedTenantContext()
  if (!context.salonId) {
    throw new AuthorizationError('No salon_id available', 'NO_SALON')
  }
  return context.salonId
}

/**
 * Validates that the caller is an authenticated superadmin.
 */
export async function requireServerSuperadmin(): Promise<TenantContext> {
  const context = await getTrustedTenantContext()
  if (context.userRole !== 'superadmin') {
    throw new AuthorizationError('FORBIDDEN: superadmin role required', 'FORBIDDEN')
  }
  return context
}

/**
 * Validates that the caller has salon management privileges for the target salon.
 */
export async function requireSalonAdmin(requestedSalonId?: string): Promise<TenantContext> {
  const context = await getTrustedTenantContext()
  if (!SALON_ADMIN_ROLES.has(context.userRole)) {
    throw new AuthorizationError('FORBIDDEN: salon admin role required', 'FORBIDDEN')
  }
  if (
    requestedSalonId &&
    context.userRole !== 'superadmin' &&
    context.salonId !== requestedSalonId
  ) {
    throw new AuthorizationError('Access denied: salon_id does not match user tenant', 'TENANT_MISMATCH')
  }
  return context
}

export async function validateTenantAccess(requestedSalonId: string): Promise<boolean> {
  const context = await getTrustedTenantContext()
  if (context.userRole === 'superadmin') {
    return true
  }
  if (context.salonId !== requestedSalonId) {
    throw new AuthorizationError('Access denied: salon_id does not match user tenant', 'TENANT_MISMATCH')
  }
  return true
}

export async function createTenantScopedClient(): Promise<{
  supabase: SupabaseClient
  salonId: string
}> {
  const supabase = createClient()
  const salonId = await getTrustedSalonId()
  return { supabase, salonId }
}

export interface TenantScopedEntity {
  id: string
  salon_id: string
  created_at?: string
  updated_at?: string
}

export interface DataOperationResult<T> {
  data: T | null
  error: Error | null
  success: boolean
}

export async function insertWithTenant<
  TableName extends keyof Database['public']['Tables'],
  T = Database['public']['Tables'][TableName]['Row']
>(
  tableName: TableName,
  data: Omit<Database['public']['Tables'][TableName]['Insert'], 'salon_id'>
): Promise<DataOperationResult<T>> {
  let salonId: string
  try {
    salonId = await getTrustedSalonId()
  } catch (err) {
    return {
      data: null,
      error: err instanceof Error ? err : new Error('Failed to get tenant context'),
      success: false,
    }
  }

  const supabase = createClient()
  const insertData = {
    ...data,
    salon_id: salonId,
  } as Database['public']['Tables'][TableName]['Insert']

  const { data: resultData, error } = await supabase
    .from(tableName)
    .insert(insertData)
    .select()
    .single()

  return {
    data: resultData as T | null,
    error,
    success: !error && resultData !== null,
  }
}

export async function updateWithTenant<
  TableName extends keyof Database['public']['Tables'],
  T = Database['public']['Tables'][TableName]['Row']
>(
  tableName: TableName,
  id: string,
  data: Omit<Database['public']['Tables'][TableName]['Update'], 'salon_id' | 'id'>
): Promise<DataOperationResult<T>> {
  let salonId: string
  try {
    salonId = await getTrustedSalonId()
  } catch (err) {
    return {
      data: null,
      error: err instanceof Error ? err : new Error('Failed to get tenant context'),
      success: false,
    }
  }

  const supabase = createClient()
  const updateData = {
    ...data,
    updated_at: new Date().toISOString(),
  } as Database['public']['Tables'][TableName]['Update']

  const { data: resultData, error } = await supabase
    .from(tableName)
    .update(updateData)
    .eq('id', id)
    .eq('salon_id', salonId)
    .select()
    .single()

  return {
    data: resultData as T | null,
    error,
    success: !error && resultData !== null,
  }
}

export async function deleteWithTenant<TableName extends keyof Database['public']['Tables']>(
  tableName: TableName,
  id: string
): Promise<{ error: Error | null; success: boolean }> {
  let salonId: string
  try {
    salonId = await getTrustedSalonId()
  } catch (err) {
    return {
      error: err instanceof Error ? err : new Error('Failed to get tenant context'),
      success: false,
    }
  }

  const supabase = createClient()
  const { error } = await supabase.from(tableName).delete().eq('id', id).eq('salon_id', salonId)

  return {
    error,
    success: !error,
  }
}
