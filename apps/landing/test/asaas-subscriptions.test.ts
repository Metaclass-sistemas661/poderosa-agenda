import assert from 'node:assert/strict'
import test from 'node:test'
import { AsaasGateway } from '../src/lib/integrations/payments/asaas'
import {
  buildWebhookIdempotencyKey,
  computeNextPlanExpiration,
  computeOverdueGraceUntil,
  getPlanMinimumPrice,
  getUnusedSiblingPaymentLinkIds,
  isMissingDatabaseColumnError,
  isSubscriptionGraceExpired,
  isSupersededSubscriptionEvent,
  normalizeAsaasAccessToken,
  parseAsaasWebhookPayload,
  parsePaymentReferenceIds,
  PLAN_PRICING,
  resolvePlanType,
} from '../src/lib/subscriptions/asaas-lifecycle'

test('normalizeAsaasAccessToken trims quotes and enforces $ prefix', () => {
  assert.equal(normalizeAsaasAccessToken('"aact_prod_abc123"'), '$aact_prod_abc123')
  assert.equal(normalizeAsaasAccessToken("'$aact_prod_xyz'"), '$aact_prod_xyz')
  assert.equal(normalizeAsaasAccessToken('  $aact_hmlg_999  '), '$aact_hmlg_999')
  assert.equal(normalizeAsaasAccessToken('   '), '')
  assert.equal(normalizeAsaasAccessToken(undefined), '')
})

test('AsaasGateway.createCheckoutLink generates RECURRENT paymentLinks restricted to PIX or CREDIT_CARD (no boleto)', async () => {
  const capturedCalls: Array<{ url: string; body: Record<string, unknown>; token: string }> = []
  const originalFetch = globalThis.fetch

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    const headers = (init?.headers ?? {}) as Record<string, string>
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    capturedCalls.push({ url, body, token: headers.access_token || '' })

    return new Response(
      JSON.stringify({
        id: `link_${capturedCalls.length}`,
        url: `https://www.asaas.com/c/link_${capturedCalls.length}`,
        billingType: body.billingType,
        chargeType: body.chargeType,
        subscriptionCycle: body.subscriptionCycle,
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    )
  }) as typeof fetch

  try {
    const gateway = new AsaasGateway()
    gateway.initialize('aact_prod_mocktoken')

    const monthlyCard = await gateway.createCheckoutLink({
      title: PLAN_PRICING.monthly.title,
      amount: PLAN_PRICING.monthly.amount,
      referenceId: 'req-monthly-1',
      customerEmail: 'salao@exemplo.com',
      customerName: 'Salão Exemplo',
      isAnnual: false,
      billingType: 'CREDIT_CARD',
    })

    const annualPix = await gateway.createCheckoutLink({
      title: PLAN_PRICING.annual.title,
      amount: PLAN_PRICING.annual.amount,
      referenceId: 'req-annual-1',
      customerEmail: 'anual@exemplo.com',
      customerName: 'Salão Anual',
      isAnnual: true,
      billingType: 'PIX',
    })

    assert.equal(monthlyCard.id, 'link_1')
    assert.equal(monthlyCard.billingType, 'CREDIT_CARD')
    assert.equal(monthlyCard.chargeType, 'RECURRENT')
    assert.equal(monthlyCard.subscriptionCycle, 'MONTHLY')
    assert.equal(capturedCalls[0].token, '$aact_prod_mocktoken')
    assert.equal(capturedCalls[0].body.chargeType, 'RECURRENT')
    assert.equal(capturedCalls[0].body.subscriptionCycle, 'MONTHLY')
    assert.equal(capturedCalls[0].body.billingType, 'CREDIT_CARD')
    assert.equal(capturedCalls[0].body.dueDateLimitDays, undefined)
    assert.equal(capturedCalls[0].body.externalReference, 'req-monthly-1')
    assert.equal(capturedCalls[0].body.notificationEnabled, true)

    assert.equal(annualPix.id, 'link_2')
    assert.equal(annualPix.billingType, 'PIX')
    assert.equal(annualPix.subscriptionCycle, 'YEARLY')
    assert.equal(capturedCalls[1].body.chargeType, 'RECURRENT')
    assert.equal(capturedCalls[1].body.subscriptionCycle, 'YEARLY')
    assert.equal(capturedCalls[1].body.billingType, 'PIX')
    assert.equal(capturedCalls[1].body.dueDateLimitDays, 3)
    assert.equal(capturedCalls[1].body.value, 478.8)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('isMissingDatabaseColumnError detects PostgreSQL 42703 and PostgREST PGRST204 safely', () => {
  assert.equal(isMissingDatabaseColumnError({ code: '42703', message: 'column does not exist' }), true)
  assert.equal(
    isMissingDatabaseColumnError({
      code: 'PGRST204',
      message: "Could not find the 'asaas_customer_id' column of 'salons' in the schema cache",
    }),
    true
  )
  assert.equal(isMissingDatabaseColumnError({ code: '23505', message: 'duplicate key' }), false)
  assert.equal(isMissingDatabaseColumnError(null), false)
})

test('isSupersededSubscriptionEvent protects active switched subscription from old cancellation webhook', () => {
  assert.equal(isSupersededSubscriptionEvent('sub_new_card', 'sub_old_pix'), true)
  assert.equal(isSupersededSubscriptionEvent('sub_same', 'sub_same'), false)
  assert.equal(isSupersededSubscriptionEvent(null, 'sub_old_pix'), false)
  assert.equal(isSupersededSubscriptionEvent('sub_new', null), false)
})

test('AsaasGateway.cancelSubscription and enableCustomerWhatsAppNotifications exclude Boleto events cleanly', async () => {
  const requests: Array<{ method: string; url: string; body: Record<string, unknown> | null }> = []
  const originalFetch = globalThis.fetch

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method || 'GET'
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null
    requests.push({ method, url, body })

    if (method === 'GET' && url.includes('/notifications')) {
      return new Response(
        JSON.stringify({
          data: [
            { id: 'n1', event: 'PAYMENT_CREATED', deleted: false, whatsappEnabledForCustomer: false },
            { id: 'n2', event: 'SEND_LINHA_DIGITAVEL', deleted: false, whatsappEnabledForCustomer: false },
            { id: 'n3', event: 'PAYMENT_OVERDUE', deleted: false, whatsappEnabledForCustomer: false },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }

    return new Response(JSON.stringify({ deleted: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  }) as typeof fetch

  try {
    const gateway = new AsaasGateway()
    gateway.initialize('aact_prod_mocktoken')

    const updated = await gateway.enableCustomerWhatsAppNotifications('cus_123')
    assert.equal(updated, 2)
    assert.equal(requests[1].method, 'PUT')
    assert.ok(requests[1].url.endsWith('/notifications/batch'))
    const batchList = requests[1].body?.notifications as Array<{ id: string; whatsappEnabledForCustomer: boolean }>
    assert.deepEqual(
      batchList.map((x) => x.id),
      ['n1', 'n3']
    )
    assert.equal(batchList.every((x) => x.whatsappEnabledForCustomer === true), true)

    await gateway.cancelSubscription('sub_old_pix')
    assert.equal(requests[2].method, 'DELETE')
    assert.ok(requests[2].url.endsWith('/subscriptions/sub_old_pix'))
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('parsePaymentReferenceIds and getUnusedSiblingPaymentLinkIds isolate dual checkout links safely', () => {
  assert.deepEqual(parsePaymentReferenceIds('link_card, link_pix , link_card'), ['link_card', 'link_pix'])
  assert.deepEqual(parsePaymentReferenceIds(null), [])
  assert.deepEqual(getUnusedSiblingPaymentLinkIds('link_card,link_pix', 'link_pix'), ['link_card'])
  assert.deepEqual(getUnusedSiblingPaymentLinkIds('link_card,link_pix', 'link_card'), ['link_pix'])
  assert.deepEqual(getUnusedSiblingPaymentLinkIds('link_only', 'link_only'), [])
})

test('parseAsaasWebhookPayload tolerates null subscription and supports SUBSCRIPTION_* events', () => {
  const detachedPayment = parseAsaasWebhookPayload({
    id: 'evt_1',
    event: 'PAYMENT_RECEIVED',
    payment: {
      id: 'pay_123',
      subscription: null,
      paymentLink: null,
      externalReference: null,
      value: '49.90',
    },
  })
  assert.ok(detachedPayment)
  assert.equal(detachedPayment.payment?.id, 'pay_123')
  assert.equal(detachedPayment.payment?.subscription, null)
  assert.equal(detachedPayment.payment?.value, 49.9)

  const subCancelled = parseAsaasWebhookPayload({
    id: 'evt_2',
    event: 'SUBSCRIPTION_INACTIVATED',
    subscription: {
      id: 'sub_abc',
      customer: 'cus_xyz',
      externalReference: 'salon-uuid',
      status: 'INACTIVE',
    },
  })
  assert.ok(subCancelled)
  assert.equal(subCancelled.subscription?.id, 'sub_abc')
  assert.equal(subCancelled.subscription?.status, 'INACTIVE')
})

test('buildWebhookIdempotencyKey prevents duplicate paid extensions without blocking late recovery after overdue', () => {
  assert.equal(buildWebhookIdempotencyKey('PAYMENT_CONFIRMED', 'pay_abc'), 'pay_abc')
  assert.equal(buildWebhookIdempotencyKey('PAYMENT_RECEIVED', 'pay_abc'), 'pay_abc')
  assert.equal(buildWebhookIdempotencyKey('PAYMENT_OVERDUE', 'pay_abc'), 'PAYMENT_OVERDUE:pay_abc')
  assert.equal(
    buildWebhookIdempotencyKey('SUBSCRIPTION_INACTIVATED', 'sub_xyz'),
    'SUBSCRIPTION_INACTIVATED:sub_xyz'
  )
})

test('computeNextPlanExpiration clamps month-end dates and preserves remaining paid days on early renewal', () => {
  // Renovação antecipada mantém dias restantes + 1 mês
  const nextFromFuture = computeNextPlanExpiration(
    '2026-12-20T12:00:00.000Z',
    'monthly',
    new Date('2026-12-10T10:00:00.000Z')
  )
  assert.equal(nextFromFuture, '2027-01-20T12:00:00.000Z')

  // Fim de mês (31/01 -> 28/02 em ano não bissexto)
  const monthEndClamp = computeNextPlanExpiration(
    '2027-01-31T15:00:00.000Z',
    'monthly',
    new Date('2027-01-15T10:00:00.000Z')
  )
  assert.equal(monthEndClamp, '2027-02-28T15:00:00.000Z')

  // Plano expirado há dias reinicia contagem a partir da data atual
  const expiredRenewal = computeNextPlanExpiration(
    '2026-10-01T00:00:00.000Z',
    'annual',
    new Date('2026-12-07T20:00:00.000Z')
  )
  assert.equal(expiredRenewal, '2027-12-07T20:00:00.000Z')
})

test('computeOverdueGraceUntil and isSubscriptionGraceExpired enforce 3-day BRT tolerance cleanly', () => {
  const now = new Date('2026-12-03T12:00:00.000Z')
  const graceUntil = computeOverdueGraceUntil('2026-12-03', now, 3)

  // Dentro da janela de carência (+2 dias): ainda não expirado
  assert.equal(isSubscriptionGraceExpired('overdue', graceUntil, new Date('2026-12-05T12:00:00.000Z')), false)
  // Após vencimento + 3 dias + 1 hora: expirado
  assert.equal(isSubscriptionGraceExpired('overdue', graceUntil, new Date('2026-12-07T04:00:00.000Z')), true)
  // Se status voltou a active, nunca bloqueia mesmo se grace antigo estivesse preenchido
  assert.equal(isSubscriptionGraceExpired('active', graceUntil, new Date('2026-12-10T00:00:00.000Z')), false)
})

test('resolvePlanType and getPlanMinimumPrice classify monthly and annual plans accurately', () => {
  assert.equal(resolvePlanType({ requestPlanType: 'annual' }), 'annual')
  assert.equal(resolvePlanType({ salonPlan: 'pro' }), 'annual')
  assert.equal(resolvePlanType({ amount: 478.8 }), 'annual')
  assert.equal(resolvePlanType({ requestPlanType: 'monthly', amount: 49.9 }), 'monthly')
  assert.equal(getPlanMinimumPrice('monthly'), 49.9)
  assert.equal(getPlanMinimumPrice('annual'), 478.8)
})
