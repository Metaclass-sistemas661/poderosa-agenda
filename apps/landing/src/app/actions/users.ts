'use server'

import { randomInt } from 'node:crypto'
import { z } from 'zod'
import { revalidatePath } from 'next/cache'
import { createAdminClient } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'
import { requireSalonOwnerOrAdmin, requireServerSuperadmin } from '@/lib/auth/tenant'
import { AuthorizationError } from '@/lib/auth/authorization'
import { resend, EMAIL_FROM } from '@/lib/resend'
import { log } from '@/lib/observability/logger'
import { formatCPF, validateCPF } from '@/lib/formatters'
import { resolveCanonicalPublicSiteUrl } from '@/lib/site-url'

function generateTemporaryPassword(length = 14): string {
  const sets = ['ABCDEFGHJKLMNPQRSTUVWXYZ', 'abcdefghijkmnpqrstuvwxyz', '23456789', '!@#$%*']
  const all = sets.join('')
  const chars = sets.map(s => s[randomInt(s.length)])
  while (chars.length < length) {
    chars.push(all[randomInt(all.length)])
  }
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1)
    ;[chars[i], chars[j]] = [chars[j], chars[i]]
  }
  return chars.join('')
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

async function sendAccessCredentialsEmail(params: {
  email: string
  name: string
  temporaryPassword: string
  salonName?: string
}): Promise<boolean> {
  if (!process.env.RESEND_API_KEY || process.env.RESEND_API_KEY === 're_placeholder') {
    return false
  }

  const baseUrl = resolveCanonicalPublicSiteUrl()
  const loginUrl = `${baseUrl}/login`
  const safeName = escapeHtml(params.name)
  const safeEmail = escapeHtml(params.email)
  const safePassword = escapeHtml(params.temporaryPassword)
  const safeContext = params.salonName
    ? `ao painel de <strong>${escapeHtml(params.salonName)}</strong>`
    : 'ao painel administrativo da <strong>Poderosa Agenda</strong>'

  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 560px; margin: 0 auto; color: #1f2937;">
      <h2 style="color: #7c3aed;">Seu acesso foi criado!</h2>
      <p>Olá, <strong>${safeName}</strong>,</p>
      <p>Sua conta de acesso ${safeContext} está pronta.</p>
      <div style="background: #f3f4f6; padding: 16px; border-radius: 8px; margin: 16px 0;">
        <p style="margin: 4px 0;"><strong>E-mail:</strong> ${safeEmail}</p>
        <p style="margin: 4px 0;"><strong>Senha temporária:</strong> <code>${safePassword}</code></p>
      </div>
      <p>Por segurança, altere sua senha no primeiro acesso em <a href="${loginUrl}">${loginUrl}</a>.</p>
    </div>
  `

  try {
    const { error } = await resend.emails.send({
      from: EMAIL_FROM,
      to: params.email,
      subject: 'Seu acesso à Poderosa Agenda foi criado',
      html,
    })
    return !error
  } catch (err) {
    log.warn('Failed to send access credentials email', {
      error: err instanceof Error ? err.message : 'unknown',
    })
    return false
  }
}

const createAdminUserSchema = z.object({
  name: z.string().trim().min(2, 'Nome inválido').max(120),
  email: z.string().trim().email('E-mail inválido').max(254).transform(v => v.toLowerCase()),
  cpf: z
    .string()
    .trim()
    .optional()
    .nullable()
    .transform(v => (v ? v.replace(/\D/g, '') : null))
    .refine(v => !v || (v.length === 11 && validateCPF(formatCPF(v))), 'CPF inválido'),
  phone: z
    .string()
    .trim()
    .optional()
    .nullable()
    .transform(v => (v ? v.replace(/\D/g, '') : null))
    .refine(v => !v || (v.length >= 10 && v.length <= 13), 'Telefone inválido'),
  role: z.enum(['owner', 'admin', 'manager', 'support', 'viewer']),
  salon_id: z.string().uuid('Salão inválido').optional().nullable(),
})

const updateAdminUserSchema = z.object({
  id: z.string().uuid('ID inválido'),
  name: z.string().trim().min(2, 'Nome inválido').max(120),
  cpf: z
    .string()
    .trim()
    .optional()
    .nullable()
    .transform(v => (v ? v.replace(/\D/g, '') : null))
    .refine(v => !v || (v.length === 11 && validateCPF(formatCPF(v))), 'CPF inválido'),
  phone: z
    .string()
    .trim()
    .optional()
    .nullable()
    .transform(v => (v ? v.replace(/\D/g, '') : null))
    .refine(v => !v || (v.length >= 10 && v.length <= 13), 'Telefone inválido'),
  role: z.enum(['superadmin', 'owner', 'admin', 'manager', 'support', 'viewer']),
  salon_id: z.string().uuid('Salão inválido').optional().nullable(),
})

const createSalonStaffSchema = z.object({
  salon_id: z.string().uuid('Salão inválido'),
  name: z.string().trim().min(2, 'Nome inválido').max(120),
  email: z.string().trim().email('E-mail inválido').max(254).transform(v => v.toLowerCase()),
  role: z.enum(['admin', 'manager', 'viewer', 'employee']),
})

export async function createAdminPanelUser(input: z.input<typeof createAdminUserSchema>) {
  try {
    const actor = await requireServerSuperadmin()
    const parsed = createAdminUserSchema.safeParse(input)
    if (!parsed.success) {
      return { success: false, error: parsed.error.issues[0]?.message || 'Dados inválidos' }
    }

    const v = parsed.data
    const admin = createAdminClient()
    const tempPassword = generateTemporaryPassword()

    const { data: authData, error: authError } = await admin.auth.admin.createUser({
      email: v.email,
      password: tempPassword,
      email_confirm: true,
      user_metadata: { name: v.name },
      app_metadata: { role: v.role },
    })

    if (authError || !authData.user) {
      const msg = authError?.message?.toLowerCase().includes('already')
        ? 'E-mail já cadastrado na plataforma'
        : 'Não foi possível criar a conta de autenticação'
      return { success: false, error: msg }
    }

    const { data: insertedUser, error: dbError } = await admin
      .from('admin_users')
      .insert({
        user_id: authData.user.id,
        name: v.name,
        email: v.email,
        cpf: v.cpf,
        phone: v.phone,
        role: v.role,
        salon_id: v.salon_id || null,
        must_change_password: true,
      })
      .select()
      .single()

    if (dbError || !insertedUser) {
      // Rollback auth identity to avoid orphan users
      await admin.auth.admin.deleteUser(authData.user.id).catch(() => {})
      if (dbError?.code === '23505') {
        return { success: false, error: 'E-mail ou CPF já cadastrado' }
      }
      log.error('Failed to insert admin_users after auth creation', dbError as unknown as Error, {
        actorId: actor.userId,
      })
      return { success: false, error: 'Erro ao salvar perfil do usuário' }
    }

    const emailSent = await sendAccessCredentialsEmail({
      email: v.email,
      name: v.name,
      temporaryPassword: tempPassword,
    })

    revalidatePath('/admin/usuarios')
    return { success: true, data: insertedUser, emailSent }
  } catch (err) {
    if (err instanceof AuthorizationError) {
      return { success: false, error: err.message }
    }
    log.error('createAdminPanelUser unexpected error', err instanceof Error ? err : undefined)
    return { success: false, error: 'Erro interno ao criar usuário' }
  }
}

export async function updateAdminPanelUser(input: z.input<typeof updateAdminUserSchema>) {
  try {
    const actor = await requireServerSuperadmin()
    const parsed = updateAdminUserSchema.safeParse(input)
    if (!parsed.success) {
      return { success: false, error: parsed.error.issues[0]?.message || 'Dados inválidos' }
    }

    const v = parsed.data
    const supabase = await createClient()
    const admin = createAdminClient()

    const { data: target } = await admin
      .from('admin_users')
      .select('user_id, role')
      .eq('id', v.id)
      .single()

    if (!target) {
      return { success: false, error: 'Usuário não encontrado' }
    }

    if (target.user_id === actor.userId && v.role !== 'superadmin') {
      return { success: false, error: 'Você não pode rebaixar seu próprio papel de Super Admin' }
    }

    // Usa o cliente SSR autenticado do Super Admin para satisfazer auth.uid() nos triggers BEFORE UPDATE
    const { data: updated, error } = await supabase
      .from('admin_users')
      .update({
        name: v.name,
        cpf: v.cpf,
        phone: v.phone,
        role: v.role,
        salon_id: v.salon_id || null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', v.id)
      .select()
      .single()

    if (error) {
      if (error.code === '23505') {
        return { success: false, error: 'CPF já vinculado a outro usuário' }
      }
      return { success: false, error: 'Erro ao atualizar usuário' }
    }

    if (target.user_id) {
      await admin.auth.admin
        .updateUserById(target.user_id, {
          user_metadata: { name: v.name },
          app_metadata: { role: v.role },
        })
        .catch(() => {})
    }

    revalidatePath('/admin/usuarios')
    return { success: true, data: updated }
  } catch (err) {
    if (err instanceof AuthorizationError) {
      return { success: false, error: err.message }
    }
    log.error('updateAdminPanelUser failed', err instanceof Error ? err : undefined)
    return { success: false, error: 'Erro interno ao atualizar usuário' }
  }
}

export async function deleteAdminPanelUser(adminUserId: string) {
  try {
    const actor = await requireServerSuperadmin()
    const idCheck = z.string().uuid('ID inválido').safeParse(adminUserId)
    if (!idCheck.success) {
      return { success: false, error: 'ID inválido' }
    }

    const admin = createAdminClient()
    const { data: target } = await admin
      .from('admin_users')
      .select('id, user_id, role')
      .eq('id', idCheck.data)
      .single()

    if (!target) {
      return { success: false, error: 'Usuário não encontrado' }
    }

    if (target.user_id === actor.userId || target.role === 'superadmin') {
      return { success: false, error: 'Não é permitido excluir um Super Admin' }
    }

    const { error: deleteErr } = await admin.from('admin_users').delete().eq('id', idCheck.data)
    if (deleteErr) {
      return { success: false, error: 'Erro ao excluir registro do usuário' }
    }

    if (target.user_id) {
      await admin.auth.admin.deleteUser(target.user_id).catch(() => {})
    }

    revalidatePath('/admin/usuarios')
    return { success: true }
  } catch (err) {
    if (err instanceof AuthorizationError) {
      return { success: false, error: err.message }
    }
    log.error('deleteAdminPanelUser failed', err instanceof Error ? err : undefined)
    return { success: false, error: 'Erro interno ao excluir usuário' }
  }
}

export async function createSalonStaffUser(input: z.input<typeof createSalonStaffSchema>) {
  try {
    const parsed = createSalonStaffSchema.safeParse(input)
    if (!parsed.success) {
      return { success: false, error: parsed.error.issues[0]?.message || 'Dados inválidos' }
    }

    const tenant = await requireSalonOwnerOrAdmin(parsed.data.salon_id)
    const targetSalonId = tenant.salonId || parsed.data.salon_id
    // Mapeia 'employee' (UI legada) para 'viewer' compatível com CHECK constraint existente
    const dbRole = parsed.data.role === 'employee' ? 'viewer' : parsed.data.role

    if (dbRole === 'admin' && !tenant.isOwner && tenant.userRole !== 'superadmin') {
      return {
        success: false,
        error: 'Apenas o proprietário do salão pode criar novos administradores',
      }
    }

    const admin = createAdminClient()
    const tempPassword = generateTemporaryPassword()

    const { data: authData, error: authError } = await admin.auth.admin.createUser({
      email: parsed.data.email,
      password: tempPassword,
      email_confirm: true,
      user_metadata: { name: parsed.data.name },
      app_metadata: { role: dbRole },
    })

    if (authError || !authData.user) {
      const msg = authError?.message?.toLowerCase().includes('already')
        ? 'E-mail já cadastrado na plataforma'
        : 'Não foi possível criar o usuário no sistema de autenticação'
      return { success: false, error: msg }
    }

    const { data: inserted, error: insertError } = await admin
      .from('admin_users')
      .insert({
        salon_id: targetSalonId,
        user_id: authData.user.id,
        name: parsed.data.name,
        email: parsed.data.email,
        role: dbRole,
        must_change_password: true,
      })
      .select()
      .single()

    if (insertError || !inserted) {
      await admin.auth.admin.deleteUser(authData.user.id).catch(() => {})
      if (insertError?.code === '23505') {
        return { success: false, error: 'E-mail já cadastrado para este usuário' }
      }
      log.error('Failed to create salon staff user', insertError as unknown as Error, {
        salonId: targetSalonId,
      })
      return { success: false, error: 'Erro ao vincular usuário ao salão' }
    }

    const { data: salon } = await admin
      .from('salons')
      .select('name')
      .eq('id', targetSalonId)
      .single()

    const emailSent = await sendAccessCredentialsEmail({
      email: parsed.data.email,
      name: parsed.data.name,
      temporaryPassword: tempPassword,
      salonName: salon?.name,
    })

    revalidatePath('/salon/configuracoes')
    return { success: true, data: inserted, emailSent }
  } catch (err) {
    if (err instanceof AuthorizationError) {
      return { success: false, error: err.message }
    }
    log.error('createSalonStaffUser unexpected error', err instanceof Error ? err : undefined)
    return { success: false, error: 'Erro interno ao adicionar membro da equipe' }
  }
}

export async function deleteSalonStaffUser(adminUserId: string, salonId: string) {
  try {
    const idCheck = z.string().uuid('ID inválido').safeParse(adminUserId)
    const salonCheck = z.string().uuid('Salão inválido').safeParse(salonId)
    if (!idCheck.success || !salonCheck.success) {
      return { success: false, error: 'Parâmetros inválidos' }
    }

    const tenant = await requireSalonOwnerOrAdmin(salonCheck.data)
    const targetSalonId = tenant.salonId || salonCheck.data

    const admin = createAdminClient()
    const { data: target } = await admin
      .from('admin_users')
      .select('id, user_id, role, salon_id, permissions')
      .eq('id', idCheck.data)
      .eq('salon_id', targetSalonId)
      .single()

    if (!target) {
      return { success: false, error: 'Membro não encontrado neste salão' }
    }

    const targetPermissions =
      target.permissions && typeof target.permissions === 'object' && !Array.isArray(target.permissions)
        ? (target.permissions as Record<string, unknown>)
        : null
    const isTargetOwner = target.role === 'owner' || targetPermissions?.owner === true

    if (target.user_id === tenant.userId || target.role === 'superadmin' || isTargetOwner) {
      return { success: false, error: 'Não é possível remover o proprietário ou sua própria conta' }
    }

    if (target.role === 'admin' && !tenant.isOwner && tenant.userRole !== 'superadmin') {
      return {
        success: false,
        error: 'Apenas o proprietário do salão pode remover outro administrador',
      }
    }

    const { error } = await admin
      .from('admin_users')
      .delete()
      .eq('id', idCheck.data)
      .eq('salon_id', targetSalonId)

    if (error) {
      return { success: false, error: 'Erro ao remover membro da equipe' }
    }

    if (target.user_id) {
      await admin.auth.admin.deleteUser(target.user_id).catch(() => {})
    }

    revalidatePath('/salon/configuracoes')
    return { success: true }
  } catch (err) {
    if (err instanceof AuthorizationError) {
      return { success: false, error: err.message }
    }
    log.error('deleteSalonStaffUser failed', err instanceof Error ? err : undefined)
    return { success: false, error: 'Erro interno ao remover usuário' }
  }
}
