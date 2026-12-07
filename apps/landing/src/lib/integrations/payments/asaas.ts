import { log } from '../../observability/logger'
import {
  ASAAS_WHATSAPP_NOTIFICATION_EVENTS,
  getAsaasApiBaseUrl,
  normalizeAsaasAccessToken,
  type CheckoutBillingType,
  type SubscriptionCycle,
} from '../../subscriptions/asaas-lifecycle'
import type {
  CheckoutLinkResult,
  CheckoutPreferenceRequest,
  PaymentGateway,
  PixChargeRequest,
  PixChargeResponse,
} from './types'

export interface AsaasPaymentDetails {
  id: string
  status: string
  value: number
  netValue?: number
  dueDate?: string | null
  billingType: string
  externalReference: string | null
  subscription: string | null
  paymentLink: string | null
  customer: string | null
  invoiceUrl: string | null
}

export interface AsaasSubscriptionDetails {
  id: string
  status: string
  cycle: string
  value: number
  nextDueDate: string | null
  customer: string | null
  externalReference: string | null
  billingType: string | null
  deleted?: boolean
}

export interface AsaasPaymentLinkDetails {
  id: string
  name: string
  url: string
  value: number
  chargeType: string
  subscriptionCycle: string | null
  externalReference: string | null
}

export class AsaasGateway implements PaymentGateway {
  private apiKey: string = ''
  private baseUrl: string = getAsaasApiBaseUrl()

  initialize(accessToken: string): void {
    this.apiKey = normalizeAsaasAccessToken(accessToken)
  }

  private async requestJson<T>(path: string, init: RequestInit = {}): Promise<T> {
    if (!this.apiKey) {
      throw new Error('Asaas is not initialized')
    }

    const response = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers: {
        access_token: this.apiKey,
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init.headers ?? {}),
      },
      cache: 'no-store',
      signal: AbortSignal.timeout(10000),
    })

    const data = (await response.json().catch(() => ({}))) as T & {
      errors?: Array<{ description?: string }>
    }

    if (!response.ok) {
      const apiErr = data?.errors?.[0]?.description
      throw new Error(apiErr || `Asaas API error (${response.status})`)
    }

    return data
  }

  async createPixCharge(request: PixChargeRequest): Promise<PixChargeResponse> {
    if (!this.apiKey) throw new Error('Asaas is not initialized')

    const customer = await this.getOrCreateCustomer(request)
    const dueDate = new Date()
    dueDate.setMinutes(dueDate.getMinutes() + (request.expiresInMinutes || 30))

    try {
      const data = await this.requestJson<{ id: string }>('/payments', {
        method: 'POST',
        body: JSON.stringify({
          customer: customer.id,
          billingType: 'PIX',
          value: request.amount,
          dueDate: dueDate.toISOString().split('T')[0],
          description: request.description,
        }),
      })

      const qrCodeData = await this.requestJson<{
        encodedImage: string
        payload: string
        expirationDate: string
      }>(`/payments/${encodeURIComponent(data.id)}/pixQrCode`, { method: 'GET' })

      log.info('Asaas Pix Charge created', { chargeId: data.id })

      return {
        id: data.id,
        qrCode: qrCodeData.encodedImage,
        qrCodeText: qrCodeData.payload,
        expiresAt: qrCodeData.expirationDate,
        gateway: 'asaas',
      }
    } catch (error) {
      log.error('Failed to create Asaas Pix Charge', error as Error)
      throw error
    }
  }

  private async getOrCreateCustomer(request: {
    customerName: string
    customerEmail?: string
    customerDocument?: string
  }): Promise<{ id: string }> {
    if (request.customerEmail) {
      const existing = await this.findCustomerByEmail(request.customerEmail).catch(() => null)
      if (existing) return existing
    }

    const data = await this.requestJson<{ id?: string }>('/customers', {
      method: 'POST',
      body: JSON.stringify({
        name: request.customerName,
        email: request.customerEmail,
        cpfCnpj: request.customerDocument,
      }),
    })

    if (!data?.id) {
      throw new Error('Asaas API Error creating customer')
    }
    return { id: data.id }
  }

  async findCustomerByEmail(email: string): Promise<{ id: string } | null> {
    const res = await this.requestJson<{ data?: Array<{ id: string }> }>(
      `/customers?email=${encodeURIComponent(email.trim().toLowerCase())}&limit=1`,
      { method: 'GET' }
    )
    const hit = res?.data?.[0]
    return hit?.id ? { id: hit.id } : null
  }

  async checkPaymentStatus(chargeId: string): Promise<'PENDING' | 'PAID' | 'EXPIRED' | 'CANCELLED'> {
    const data = await this.getPayment(chargeId)
    if (data.status === 'RECEIVED' || data.status === 'CONFIRMED') return 'PAID'
    if (data.status === 'OVERDUE') return 'EXPIRED'
    if (data.status === 'REFUNDED') return 'CANCELLED'
    return 'PENDING'
  }

  async getPayment(paymentId: string): Promise<AsaasPaymentDetails> {
    return this.requestJson<AsaasPaymentDetails>(
      `/payments/${encodeURIComponent(paymentId)}`,
      { method: 'GET' }
    )
  }

  async getSubscription(subscriptionId: string): Promise<AsaasSubscriptionDetails> {
    return this.requestJson<AsaasSubscriptionDetails>(
      `/subscriptions/${encodeURIComponent(subscriptionId)}`,
      { method: 'GET' }
    )
  }

  async getPaymentLink(linkId: string): Promise<AsaasPaymentLinkDetails> {
    return this.requestJson<AsaasPaymentLinkDetails>(
      `/paymentLinks/${encodeURIComponent(linkId)}`,
      { method: 'GET' }
    )
  }

  async handleWebhook(payload: {
    event?: string
    payment?: { id?: string }
  }): Promise<{ chargeId: string; status: 'PAID' | 'EXPIRED' | 'CANCELLED' } | null> {
    const paymentId = payload?.payment?.id
    if (!paymentId) return null
    if (payload.event === 'PAYMENT_RECEIVED' || payload.event === 'PAYMENT_CONFIRMED') {
      return { chargeId: paymentId, status: 'PAID' }
    }
    if (payload.event === 'PAYMENT_OVERDUE') {
      return { chargeId: paymentId, status: 'EXPIRED' }
    }
    return null
  }

  /**
   * Gera um Link de Pagamento recorrente (Assinatura Mensal ou Anual no Asaas).
   * Aceita exclusivamente PIX ou CARTÃO DE CRÉDITO (opção de boleto desabilitada).
   */
  async createCheckoutLink(request: CheckoutPreferenceRequest): Promise<CheckoutLinkResult> {
    if (!this.apiKey) throw new Error('Asaas is not initialized')

    const subscriptionCycle: SubscriptionCycle = request.isAnnual ? 'YEARLY' : 'MONTHLY'
    const billingType: CheckoutBillingType = request.billingType ?? 'CREDIT_CARD'

    try {
      const payload: Record<string, unknown> = {
        name: request.title,
        description: `${request.title} — Assinatura recorrente sem fidelidade`,
        billingType,
        chargeType: 'RECURRENT',
        subscriptionCycle,
        value: request.amount,
        notificationEnabled: true,
        externalReference: request.referenceId,
      }

      if (billingType === 'PIX') {
        payload.dueDateLimitDays = 3
      }

      const data = await this.requestJson<{
        id: string
        url: string
        billingType?: string
        chargeType?: string
        subscriptionCycle?: string | null
      }>('/paymentLinks', {
        method: 'POST',
        body: JSON.stringify(payload),
      })

      if (!data?.id || !data?.url) {
        throw new Error('Asaas API did not return payment link ID or URL')
      }

      log.info('Asaas Recurrent Payment Link created', {
        linkId: data.id,
        billingType,
        chargeType: data.chargeType || 'RECURRENT',
        subscriptionCycle: data.subscriptionCycle || subscriptionCycle,
      })

      return {
        id: data.id,
        url: data.url,
        billingType,
        chargeType: 'RECURRENT',
        subscriptionCycle,
      }
    } catch (error) {
      log.error('Failed to create Asaas Recurrent Checkout Link', error as Error)
      throw error
    }
  }

  /**
   * Desativa um Link de Pagamento no Asaas (ex: link irmão após pagamento concluído em outro método).
   */
  async deactivatePaymentLink(linkId: string): Promise<void> {
    if (!linkId) return
    await this.requestJson(`/paymentLinks/${encodeURIComponent(linkId)}`, {
      method: 'PUT',
      body: JSON.stringify({ active: false }),
    })
  }

  /**
   * Cancela/remove uma assinatura no Asaas (remove também faturas pendentes/vencidas dela).
   */
  async cancelSubscription(subscriptionId: string): Promise<void> {
    if (!subscriptionId) return
    await this.requestJson(`/subscriptions/${encodeURIComponent(subscriptionId)}`, {
      method: 'DELETE',
    })
    log.info('Asaas Subscription cancelled', { subscriptionId })
  }

  /**
   * Habilita notificações automáticas por WhatsApp para eventos não-boleto de um cliente Asaas.
   */
  async enableCustomerWhatsAppNotifications(customerId: string): Promise<number> {
    if (!customerId) return 0
    const list = await this.requestJson<{
      data?: Array<{
        id: string
        event: string
        deleted?: boolean
        whatsappEnabledForCustomer?: boolean
      }>
    }>(`/customers/${encodeURIComponent(customerId)}/notifications?limit=50`, { method: 'GET' })

    const updates = (list.data ?? [])
      .filter(
        (n) =>
          Boolean(n.id) &&
          !n.deleted &&
          ASAAS_WHATSAPP_NOTIFICATION_EVENTS.has(n.event) &&
          !n.whatsappEnabledForCustomer
      )
      .map((n) => ({
        id: n.id,
        enabled: true,
        emailEnabledForCustomer: true,
        smsEnabledForCustomer: true,
        whatsappEnabledForCustomer: true,
      }))

    if (updates.length === 0) return 0

    await this.requestJson('/notifications/batch', {
      method: 'PUT',
      body: JSON.stringify({
        customer: customerId,
        notifications: updates,
      }),
    })

    log.info('Asaas customer WhatsApp notifications enabled', {
      customerId,
      updatedCount: updates.length,
    })

    return updates.length
  }

  async createCheckoutPreference(request: CheckoutPreferenceRequest): Promise<string> {
    const result = await this.createCheckoutLink(request)
    return result.url
  }

  /**
   * Cria uma assinatura recorrente direta (/v3/subscriptions) para um cliente já existente no Asaas.
   * Restrito a PIX ou CARTÃO DE CRÉDITO (sem boleto).
   */
  async createSubscription(params: {
    customerId: string
    value: number
    cycle: SubscriptionCycle
    nextDueDate: string
    description: string
    externalReference: string
    billingType?: CheckoutBillingType
  }): Promise<AsaasSubscriptionDetails> {
    return this.requestJson<AsaasSubscriptionDetails>('/subscriptions', {
      method: 'POST',
      body: JSON.stringify({
        customer: params.customerId,
        billingType: params.billingType ?? 'PIX',
        value: params.value,
        nextDueDate: params.nextDueDate,
        cycle: params.cycle,
        description: params.description,
        externalReference: params.externalReference,
      }),
    })
  }
}
