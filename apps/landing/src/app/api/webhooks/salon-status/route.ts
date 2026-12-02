import { NextResponse } from 'next/server'
import { z } from 'zod'
import SalonStatusEmail from '@/emails/SalonStatusEmail'
import { createAdminClient } from '@/lib/supabase/admin'
import { resend, EMAIL_FROM } from '@/lib/resend'
import { requireServerSuperadmin } from '@/lib/auth/tenant'
import { AuthorizationError } from '@/lib/auth/authorization'
import { log } from '@/lib/observability/logger'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const salonStatusSchema = z.object({
  salonId: z.string().uuid('salonId inválido'),
  status: z.enum(['active', 'inactive', 'suspended', 'overdue']),
})

export async function POST(request: Request) {
  try {
    // 1. Apenas superadmin autenticado pode disparar este endpoint
    await requireServerSuperadmin()

    const body = await request.json().catch(() => null)
    const parsed = salonStatusSchema.safeParse(body)

    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || 'Payload inválido' },
        { status: 400 }
      )
    }

    const { salonId, status } = parsed.data

    if (!process.env.RESEND_API_KEY) {
      log.warn('RESEND_API_KEY not configured. Simulating salon status email.', { salonId, status })
      return NextResponse.json({ success: true, simulated: true })
    }

    const supabaseAdmin = createAdminClient()

    const { data: salon, error: salonError } = await supabaseAdmin
      .from('salons')
      .select('name')
      .eq('id', salonId)
      .single()

    if (salonError || !salon) {
      return NextResponse.json({ error: 'Salon not found' }, { status: 404 })
    }

    const { data: adminUser, error: adminError } = await supabaseAdmin
      .from('admin_users')
      .select('name, email')
      .eq('salon_id', salonId)
      .order('created_at', { ascending: true })
      .limit(1)
      .single()

    if (adminError || !adminUser?.email) {
      return NextResponse.json(
        { error: 'Salon owner not found or missing email' },
        { status: 404 }
      )
    }

    const subjectMap: Record<typeof status, string> = {
      active: 'Sua conta na Poderosa Agenda foi ativada! 🎉',
      inactive: 'Aviso: Sua conta foi inativada',
      suspended: 'Aviso Importante: Conta Suspensa',
      overdue: 'Aviso de Pendência Financeira',
    }

    const { data, error: resendError } = await resend.emails.send({
      from: EMAIL_FROM,
      to: adminUser.email,
      subject: subjectMap[status],
      react: SalonStatusEmail({
        salonName: salon.name,
        ownerName: adminUser.name,
        status,
      }),
    })

    if (resendError) {
      log.error('Resend error in salon-status webhook', new Error(resendError.message), { salonId, status })
      return NextResponse.json({ error: 'Failed to deliver notification email' }, { status: 502 })
    }

    return NextResponse.json({ success: true, data })
  } catch (error) {
    if (error instanceof AuthorizationError) {
      return NextResponse.json({ error: error.message }, { status: error.statusCode })
    }
    log.error('Error sending salon status email', error instanceof Error ? error : undefined)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
