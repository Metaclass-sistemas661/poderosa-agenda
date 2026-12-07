import type { CheckoutBillingType } from '../../subscriptions/asaas-lifecycle'

export interface PixChargeRequest {
  amount: number
  description: string
  customerName: string
  customerEmail?: string
  customerDocument?: string // CPF/CNPJ
  expiresInMinutes?: number
}

export interface PixChargeResponse {
  id: string
  qrCode: string
  qrCodeText: string // "Copia e Cola"
  expiresAt: string
  gateway: 'asaas'
}

export interface CheckoutPreferenceRequest {
  title: string
  amount: number
  referenceId: string
  customerEmail: string
  customerName: string
  isAnnual?: boolean
  billingType?: CheckoutBillingType
}

export interface CheckoutLinkResult {
  id: string
  url: string
  billingType: CheckoutBillingType
  chargeType: 'RECURRENT' | 'DETACHED'
  subscriptionCycle: 'MONTHLY' | 'YEARLY' | null
}

export interface PaymentGateway {
  /**
   * Inicializa o gateway com as credenciais do salão ou da plataforma
   */
  initialize(accessToken: string): void

  /**
   * Gera uma cobrança via Pix Dinâmico
   */
  createPixCharge(request: PixChargeRequest): Promise<PixChargeResponse>

  /**
   * Gera uma URL de Checkout recorrente (Assinatura)
   */
  createCheckoutPreference?(request: CheckoutPreferenceRequest): Promise<string>

  /**
   * Gera um link estruturado de Checkout recorrente retornando ID e URL
   */
  createCheckoutLink?(request: CheckoutPreferenceRequest): Promise<CheckoutLinkResult>

  /**
   * Verifica o status de um pagamento
   */
  checkPaymentStatus(chargeId: string): Promise<'PENDING' | 'PAID' | 'EXPIRED' | 'CANCELLED'>

  /**
   * Processa Webhooks do Gateway
   */
  handleWebhook(payload: unknown, signature?: string): Promise<{
    chargeId: string
    status: 'PAID' | 'EXPIRED' | 'CANCELLED'
  } | null>
}
