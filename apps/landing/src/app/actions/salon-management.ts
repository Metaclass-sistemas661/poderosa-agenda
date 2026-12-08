'use server'

import { z } from 'zod'
import { revalidatePath } from 'next/cache'
import SalonStatusEmail from '@/emails/SalonStatusEmail'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireServerSuperadmin } from '@/lib/auth/tenant'
import { AuthorizationError } from '@/lib/auth/authorization'
import { resend, EMAIL_FROM } from '@/lib/resend'
import { log } from '@/lib/observability/logger'

interface ActionResult {
  success: boolean
  error?: string
  data?: Record<string, unknown>
}

const salonIdSchema = z.string().uuid('ID do salão inválido')
const salonStatusSchema = z.enum(['active', 'inactive', 'suspended'])

const updateSalonSchema = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  owner_name: z.string().trim().min(2).max(120).optional(),
  phone: z.string().trim().min(8).max(30).optional(),
  city: z.string().trim().min(2).max(100).optional(),
  state: z.string().trim().min(2).max(4).optional(),
  plan: z.enum(['starter', 'basic', 'pro', 'enterprise']).optional(),
  status: salonStatusSchema.optional(),
  cnpj: z.string().trim().max(24).optional().nullable(),
  owner_cpf: z.string().trim().max(24).optional().nullable(),
  address: z.string().trim().max(255).optional().nullable(),
  professionals_count: z.string().trim().max(30).optional(),
  email: z.string().trim().email().max(254).optional(),
  zip_code: z.string().trim().max(16).optional().nullable(),
  address_number: z.string().trim().max(20).optional().nullable(),
  neighborhood: z.string().trim().max(100).optional().nullable(),
})

async function notifySalonStatusChange(
  salonId: string,
  status: 'active' | 'inactive' | 'suspended'
): Promise<void> {
  if (!process.env.RESEND_API_KEY) {
    return
  }

  try {
    const admin = createAdminClient()
    const [{ data: salon }, { data: owner }] = await Promise.all([
      admin.from('salons').select('name').eq('id', salonId).single(),
      admin
        .from('admin_users')
        .select('name, email')
        .eq('salon_id', salonId)
        .order('created_at', { ascending: true })
        .limit(1)
        .single(),
    ])

    if (!salon || !owner?.email) return

    const subjectMap: Record<typeof status, string> = {
      active: 'Sua conta na Poderosa Agenda foi ativada! 🎉',
      inactive: 'Aviso: Sua conta foi inativada',
      suspended: 'Aviso Importante: Conta Suspensa',
    }

    const { error } = await resend.emails.send({
      from: EMAIL_FROM,
      to: owner.email,
      subject: subjectMap[status],
      react: SalonStatusEmail({
        salonName: salon.name,
        ownerName: owner.name,
        status,
      }),
    })

    if (error) {
      log.warn('Failed to send salon status notification email', {
        salonId,
        status,
        error: error.message,
      })
    }
  } catch (err) {
    log.warn('Non-blocking error sending salon status email', {
      salonId,
      status,
      error: err instanceof Error ? err.message : 'unknown',
    })
  }
}

export async function changeSalonStatus(
  salonId: string,
  newStatus: 'active' | 'inactive' | 'suspended',
  reason?: string
): Promise<ActionResult> {
  try {
    const idCheck = salonIdSchema.safeParse(salonId)
    const statusCheck = salonStatusSchema.safeParse(newStatus)
    if (!idCheck.success || !statusCheck.success) {
      return { success: false, error: 'Parâmetros inválidos.' }
    }

    const actor = await requireServerSuperadmin()
    const supabase = await createClient()

    const { data, error } = await supabase.rpc('change_salon_status', {
      p_salon_id: idCheck.data,
      p_new_status: statusCheck.data,
      p_reason: reason?.trim().slice(0, 500) || null,
      p_actor_id: actor.userId,
    })

    if (error) return { success: false, error: error.message }
    if (!data?.success) return { success: false, error: data?.error || 'Erro desconhecido' }

    await notifySalonStatusChange(idCheck.data, statusCheck.data)

    revalidatePath('/admin/saloes')
    revalidatePath('/admin')
    return { success: true, data }
  } catch (err) {
    if (err instanceof AuthorizationError) {
      return { success: false, error: err.message }
    }
    log.error('changeSalonStatus failed', err instanceof Error ? err : undefined, { salonId })
    return { success: false, error: 'Erro interno ao alterar status do salão' }
  }
}

export async function deleteSalon(salonId: string, reason?: string): Promise<ActionResult> {
  try {
    const idCheck = salonIdSchema.safeParse(salonId)
    if (!idCheck.success) {
      return { success: false, error: 'ID do salão inválido.' }
    }

    const actor = await requireServerSuperadmin()
    const supabase = await createClient()

    const { data, error } = await supabase.rpc('soft_delete_salon', {
      p_salon_id: idCheck.data,
      p_reason: reason?.trim().slice(0, 500) || 'Excluído pelo administrador',
      p_actor_id: actor.userId,
    })

    if (error) return { success: false, error: error.message }
    if (!data?.success) return { success: false, error: data?.error || 'Erro desconhecido' }

    revalidatePath('/admin/saloes')
    revalidatePath('/admin')
    return { success: true, data }
  } catch (err) {
    if (err instanceof AuthorizationError) {
      return { success: false, error: err.message }
    }
    log.error('deleteSalon failed', err instanceof Error ? err : undefined, { salonId })
    return { success: false, error: 'Erro interno ao excluir salão' }
  }
}

export async function restoreSalon(salonId: string): Promise<ActionResult> {
  try {
    const idCheck = salonIdSchema.safeParse(salonId)
    if (!idCheck.success) {
      return { success: false, error: 'ID do salão inválido.' }
    }

    const actor = await requireServerSuperadmin()
    const supabase = await createClient()

    const { data, error } = await supabase.rpc('restore_deleted_salon', {
      p_salon_id: idCheck.data,
      p_actor_id: actor.userId,
    })

    if (error) return { success: false, error: error.message }
    if (!data?.success) return { success: false, error: data?.error || 'Erro desconhecido' }

    revalidatePath('/admin/saloes')
    revalidatePath('/admin')
    return { success: true, data }
  } catch (err) {
    if (err instanceof AuthorizationError) {
      return { success: false, error: err.message }
    }
    log.error('restoreSalon failed', err instanceof Error ? err : undefined, { salonId })
    return { success: false, error: 'Erro interno ao restaurar salão' }
  }
}

export async function updateSalonDetails(
  salonId: string,
  data: {
    name?: string
    owner_name?: string
    phone?: string
    city?: string
    state?: string
    plan?: string
    status?: string
    cnpj?: string
    owner_cpf?: string
    address?: string
    professionals_count?: string
    email?: string
    zip_code?: string
    address_number?: string
    neighborhood?: string
  },
  previousStatus?: string
): Promise<ActionResult> {
  try {
    const idCheck = salonIdSchema.safeParse(salonId)
    const parsedData = updateSalonSchema.safeParse(data)
    if (!idCheck.success || !parsedData.success) {
      return {
        success: false,
        error: parsedData.success ? 'ID do salão inválido' : parsedData.error.issues[0]?.message || 'Dados inválidos',
      }
    }

    const actor = await requireServerSuperadmin()
    const supabase = await createClient()
    const v = parsedData.data

    const { data: result, error } = await supabase.rpc('update_salon_details', {
      p_salon_id: idCheck.data,
      p_actor_id: actor.userId,
      p_name: v.name,
      p_owner_name: v.owner_name,
      p_phone: v.phone,
      p_city: v.city,
      p_state: v.state,
      p_plan: v.plan,
      p_status: v.status,
      p_cnpj: v.cnpj,
      p_owner_cpf: v.owner_cpf,
      p_address: v.address,
      p_professionals_count: v.professionals_count,
      p_email: v.email,
      p_zip_code: v.zip_code,
      p_address_number: v.address_number,
      p_neighborhood: v.neighborhood,
    })

    if (error) return { success: false, error: error.message }
    if (!result?.success) return { success: false, error: result?.error || 'Erro desconhecido' }

    if (v.status && v.status !== previousStatus) {
      await notifySalonStatusChange(idCheck.data, v.status)
    }

    revalidatePath('/admin/saloes')
    revalidatePath('/admin')
    return { success: true, data: result }
  } catch (err) {
    if (err instanceof AuthorizationError) {
      return { success: false, error: err.message }
    }
    log.error('updateSalonDetails failed', err instanceof Error ? err : undefined, { salonId })
    return { success: false, error: 'Erro interno ao atualizar dados do salão' }
  }
}
