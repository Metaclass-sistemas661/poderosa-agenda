'use server'

import { z } from 'zod'
import { createAdminClient } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'
import { revalidatePath } from 'next/cache'
import { createPaymentGateway } from '@/lib/integrations/payments'
import { normalizeAsaasAccessToken, PLAN_PRICING } from '@/lib/subscriptions/asaas-lifecycle'
import { render } from '@react-email/render'
import { requireServerSuperadmin } from '@/lib/auth/tenant'
import { AuthorizationError } from '@/lib/auth/authorization'
import { log } from '@/lib/observability/logger'
import ApprovalPaymentEmail from '@/emails/ApprovalPaymentEmail'
import { resend, EMAIL_FROM } from '@/lib/resend'

const DEFAULT_PLAN_PRICE = PLAN_PRICING.monthly.amount
const ANNUAL_PLAN_PRICE = PLAN_PRICING.annual.amount
const DEFAULT_PLAN_TITLE = PLAN_PRICING.monthly.title

interface ProvisionResult {
    success: boolean
    error?: string
}

const uuidSchema = z.string().uuid('ID da solicitação inválido')

const manualSalonSchema = z.object({
    salon_name: z.string().trim().min(2, 'Nome do salão inválido').max(120),
    owner_name: z.string().trim().min(2, 'Nome do responsável inválido').max(120),
    email: z.string().trim().email('E-mail inválido').max(254).transform(v => v.toLowerCase()),
    phone: z.string().trim().min(8, 'Telefone inválido').max(30),
    city: z.string().trim().min(2, 'Cidade inválida').max(100),
    state: z.string().trim().min(2, 'UF inválida').max(4).transform(v => v.toUpperCase()),
    professionals: z.string().trim().min(1).max(30),
    plan_type: z.enum(['monthly', 'annual']).optional().default('monthly'),
})

// ============================================================================
// F01 (P0): Approve Request & Generate Payment Link
// ============================================================================

/**
 * Enterprise-grade Server Action for Approving a Request.
 * 
 * New Orchestration pattern (Saga):
 *   1. Authorize (server-side)
 *   2. Pre-validate request status
 *   3. Generate Mercado Pago Checkout Preference (Link)
 *   4. Update Request status to 'awaiting_payment'
 *   5. Send React Email with the payment link
 */
export async function approveAndProvisionSalon(requestId: string): Promise<ProvisionResult> {
    try {
        const parsedId = uuidSchema.safeParse(requestId)
        if (!parsedId.success) {
            return { success: false, error: 'ID da solicitação inválido.' }
        }

        // 1. Authorization: Only superadmins can approve
        await requireServerSuperadmin()

        const supabase = await createClient()
        const supabaseAdmin = createAdminClient()

        // 2. Pre-check: Ensure request exists and is pending
        const { data: request, error: reqError } = await supabase
            .from('access_requests')
            .select('*')
            .eq('id', parsedId.data)
            .single()

        if (reqError || !request) {
            return { success: false, error: 'Solicitação não encontrada.' }
        }

        if (request.status !== 'pending') {
            return { success: false, error: 'Esta solicitação já foi processada.' }
        }

        // 3. Generate Asaas Recurrent Checkout Link (Monthly / Annual Subscription)
        const asaasToken = normalizeAsaasAccessToken(process.env.ASAAS_ACCESS_TOKEN)
        const paymentGateway = createPaymentGateway('asaas', asaasToken)

        let creditCardPaymentLink = ''
        let pixPaymentLink = ''
        let paymentLinkId: string | null = null

        const isAnnualPlan = request.plan_type === 'annual'
        const finalPrice = isAnnualPlan ? ANNUAL_PLAN_PRICE : DEFAULT_PLAN_PRICE
        const finalTitle = isAnnualPlan ? PLAN_PRICING.annual.title : DEFAULT_PLAN_TITLE

        const baseRequest = {
            title: finalTitle,
            amount: finalPrice,
            referenceId: parsedId.data,
            customerEmail: request.email,
            customerName: request.owner_name,
            isAnnual: isAnnualPlan
        }

        if (paymentGateway.createCheckoutLink) {
            const [cardAttempt, pixAttempt] = await Promise.allSettled([
                paymentGateway.createCheckoutLink({ ...baseRequest, billingType: 'CREDIT_CARD' }),
                paymentGateway.createCheckoutLink({ ...baseRequest, billingType: 'PIX' }),
            ])

            if (cardAttempt.status === 'fulfilled' && pixAttempt.status === 'fulfilled') {
                creditCardPaymentLink = cardAttempt.value.url
                pixPaymentLink = pixAttempt.value.url
                paymentLinkId = `${cardAttempt.value.id},${pixAttempt.value.id}`
            } else {
                // Reverte eventual link parcial para não deixar links órfãos em caso de falha
                const partialId =
                    cardAttempt.status === 'fulfilled'
                        ? cardAttempt.value.id
                        : pixAttempt.status === 'fulfilled'
                            ? pixAttempt.value.id
                            : null
                if (partialId && 'deactivatePaymentLink' in paymentGateway && typeof paymentGateway.deactivatePaymentLink === 'function') {
                    await paymentGateway.deactivatePaymentLink(partialId).catch(() => undefined)
                }
                const firstError =
                    cardAttempt.status === 'rejected'
                        ? cardAttempt.reason
                        : pixAttempt.status === 'rejected'
                            ? pixAttempt.reason
                            : new Error('Falha ao criar links de checkout')
                throw firstError
            }
        } else if (paymentGateway.createCheckoutPreference) {
            creditCardPaymentLink = await paymentGateway.createCheckoutPreference({
                ...baseRequest,
                billingType: 'CREDIT_CARD'
            })
        } else {
            throw new Error('Gateway Asaas não suporta links de checkout')
        }

        if (!creditCardPaymentLink && !pixPaymentLink) {
            log.error('[PROVISIONING] Failed to generate Asaas link', undefined, { requestId: parsedId.data })
            return { success: false, error: 'Falha ao gerar link de pagamento no Asaas.' }
        }

        // 4. Atomic status transition (prevents race condition between concurrent approvals)
        const { data: lockedRow, error: updateError } = await supabaseAdmin
            .from('access_requests')
            .update({
                status: 'awaiting_payment',
                payment_status: 'pending',
                payment_amount: finalPrice,
                payment_reference: paymentLinkId,
                onboarding_stage: 'payment_pending',
                updated_at: new Date().toISOString(),
            })
            .eq('id', parsedId.data)
            .eq('status', 'pending')
            .select('id')
            .maybeSingle()

        if (updateError) {
            log.error('[PROVISIONING] DB update failed', updateError as unknown as Error, { requestId: parsedId.data })
            return { success: false, error: 'Falha ao atualizar o status no banco de dados.' }
        }
        if (!lockedRow) {
            return { success: false, error: 'Esta solicitação já foi processada por outra operação.' }
        }

        // 5. Send Highly Stylized React Email (Hybrid: Sync + Outbox Fallback)
        // Enterprise pattern: Try to send immediately, fall back to outbox if it fails
        const emailSubject = 'Sua conta na Poderosa Agenda foi aprovada! 🎉';
        let emailSent = false;

        try {
            const emailHtml = await render(ApprovalPaymentEmail({
                salonName: request.salon_name,
                paymentLink: creditCardPaymentLink || pixPaymentLink,
                creditCardPaymentLink: creditCardPaymentLink || undefined,
                pixPaymentLink: pixPaymentLink || undefined,
                planPrice: finalPrice.toFixed(2).replace('.', ','),
                isAnnual: isAnnualPlan
            }));

            // First, try to send directly via Resend (immediate delivery)
            try {
                const result = await resend.emails.send({
                    from: EMAIL_FROM,
                    to: request.email,
                    subject: emailSubject,
                    html: emailHtml
                });

                if (result.data?.id) {
                    emailSent = true;
                    console.log('[PROVISIONING] Email sent successfully via Resend:', result.data.id);

                    // Also insert into outbox as 'sent' for audit trail
                    await supabaseAdmin
                        .from('email_outbox')
                        .insert({
                            to_email: request.email,
                            subject: emailSubject,
                            html_body: emailHtml,
                            status: 'sent',
                            attempts: 1
                        });
                } else if (result.error) {
                    console.error('[PROVISIONING] Resend API error:', result.error);
                    throw new Error(result.error.message || 'Resend send failed');
                }
            } catch (sendError: any) {
                // Direct send failed - fallback to outbox for cron/webhook processing
                console.error('[PROVISIONING] Direct email send failed. This is often caused by an invalid RESEND_API_KEY or an unverified domain in Resend. Falling back to outbox queue:', sendError);

                const { error: outboxError } = await supabaseAdmin
                    .from('email_outbox')
                    .insert({
                        to_email: request.email,
                        subject: emailSubject,
                        html_body: emailHtml,
                        status: 'pending',
                        attempts: 0,
                        last_error: sendError.message || 'Direct send failed'
                    });

                if (outboxError) {
                    console.error('[PROVISIONING] Failed to queue email in outbox:', outboxError);
                } else {
                    console.log('[PROVISIONING] Email queued in outbox for retry');
                }
            }
        } catch (emailErr: any) {
            console.error('[PROVISIONING] Email rendering/processing failed:', emailErr);
        }

        revalidatePath('/admin/solicitacoes')
        revalidatePath('/admin/saloes')
        revalidatePath('/admin')
        return { success: true }
    } catch (err: unknown) {
        if (err instanceof AuthorizationError) {
            return { success: false, error: err.message }
        }
        log.error('[PROVISIONING] Fatal error', err instanceof Error ? err : undefined, { requestId })
        return { success: false, error: 'Erro interno no servidor ao aprovar solicitação.' }
    }
}

// ============================================================================
// F01: Reject Salon Request
// ============================================================================

/**
 * Server Action for rejecting an access request.
 * 
 * Flow: Validate → Update status → Audit log → Done
 * No Auth identity or tenant is created for rejected requests.
 */
export async function rejectSalonRequest(requestId: string): Promise<ProvisionResult> {
    try {
        const parsedId = uuidSchema.safeParse(requestId)
        if (!parsedId.success) {
            return { success: false, error: 'ID da solicitação inválido.' }
        }

        const actor = await requireServerSuperadmin()
        const supabase = await createClient()

        const { data: request, error: fetchError } = await supabase
            .from('access_requests')
            .select('status')
            .eq('id', parsedId.data)
            .single()

        if (fetchError || !request) {
            return { success: false, error: 'Solicitação não encontrada.' }
        }

        if (request.status !== 'pending') {
            return { success: false, error: 'Esta solicitação não está pendente.' }
        }

        const { error: updateError } = await supabase
            .from('access_requests')
            .update({ status: 'rejected', updated_at: new Date().toISOString() })
            .eq('id', parsedId.data)
            .eq('status', 'pending')

        if (updateError) {
            log.error('[REJECTION] Update failed', updateError as unknown as Error, { requestId: parsedId.data })
            return { success: false, error: 'Erro ao atualizar o banco de dados.' }
        }

        const { error: auditError } = await supabase.from('audit_logs').insert({
            operation: 'REQUEST_REJECTED',
            user_id: actor.userId,
            target_table: 'access_requests',
            target_id: parsedId.data,
            status: 'SUCCESS',
            created_at: new Date().toISOString()
        })
        if (auditError) {
            log.warn('[REJECTION] Audit log failed (non-blocking)', { requestId: parsedId.data })
        }

        revalidatePath('/admin/solicitacoes')
        revalidatePath('/admin')
        return { success: true }
    } catch (error) {
        if (error instanceof AuthorizationError) {
            return { success: false, error: error.message }
        }
        log.error('[PROVISIONING] Unexpected error rejecting request', error instanceof Error ? error : undefined, { requestId })
        return { success: false, error: 'Erro interno ao rejeitar solicitação.' }
    }
}

// ============================================================================
// F04 (P1): Manual Tenant Creation (Canonical Pipeline)
// ============================================================================

/**
 * Enterprise-grade Server Action for Manual Tenant Creation.
 * 
 * Reuses the canonical provisioning pipeline by creating an access_request
 * record first, then calling approveAndProvisionSalon.
 * 
 * This ensures a single code path for all tenant provisioning:
 *   - Organic (Landing → Approve) 
 *   - Manual (Super Admin → Create)
 */
export async function createSalonManual(salonData: {
    salon_name: string
    owner_name: string
    email: string
    phone: string
    city: string
    state: string
    professionals: string
    plan_type?: 'monthly' | 'annual'
}): Promise<ProvisionResult> {
    try {
        await requireServerSuperadmin()

        const parsed = manualSalonSchema.safeParse(salonData)
        if (!parsed.success) {
            return { success: false, error: parsed.error.issues[0]?.message || 'Dados inválidos' }
        }

        const supabase = await createClient()
        const { data: request, error: reqError } = await supabase
            .from('access_requests')
            .insert({
                salon_name: parsed.data.salon_name,
                owner_name: parsed.data.owner_name,
                email: parsed.data.email,
                phone: parsed.data.phone,
                city: parsed.data.city,
                state: parsed.data.state,
                professionals: parsed.data.professionals,
                plan_type: parsed.data.plan_type,
                message: '[MANUAL] Criado diretamente pelo Super Admin',
                status: 'pending'
            })
            .select('id')
            .single()

        if (reqError || !request) {
            log.error('[MANUAL_CREATION] Failed to create access request', reqError as unknown as Error)
            return { success: false, error: 'Erro ao criar registro base para o salão.' }
        }

        return await approveAndProvisionSalon(request.id)
    } catch (error) {
        if (error instanceof AuthorizationError) {
            return { success: false, error: error.message }
        }
        log.error('[MANUAL_CREATION] Unexpected error', error instanceof Error ? error : undefined)
        return { success: false, error: 'Ocorreu um erro interno.' }
    }
}
