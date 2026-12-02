// Verifica pré-requisitos e (com --send) reprocessa um pagamento Asaas no webhook de produção.
// Uso: node scripts/replay-asaas-webhook.mjs <paymentId> [--send]
import fs from 'node:fs'
const env = Object.fromEntries(fs.readFileSync(new URL('../.env.local', import.meta.url), 'utf8').split(/\r?\n/).filter(l => l.includes('=') && !l.startsWith('#')).map(l => { const i = l.indexOf('='); return [l.slice(0, i).trim(), l.slice(i + 1).trim().replace(/^["']|["']$/g, '')] }))
const paymentId = process.argv[2]
const send = process.argv.includes('--send')
if (!paymentId) throw new Error('paymentId obrigatório')
const WEBHOOK = 'https://poderosaagenda.com.br/api/webhooks/asaas'

// 1. Migration 27 aplicada? (assinatura com p_payment)
const rpc = await fetch(env.NEXT_PUBLIC_SUPABASE_URL + '/rest/v1/rpc/provision_tenant', {
  method: 'POST',
  headers: { apikey: env.SUPABASE_SERVICE_ROLE_KEY, Authorization: 'Bearer ' + env.SUPABASE_SERVICE_ROLE_KEY, 'Content-Type': 'application/json' },
  body: JSON.stringify({ p_request_id: '00000000-0000-0000-0000-000000000000', p_auth_user_id: '00000000-0000-0000-0000-000000000000', p_actor_id: '00000000-0000-0000-0000-000000000000', p_payment: null }),
}).then(r => r.json())
const migrationOk = String(rpc.message || '').startsWith('Request not found')
console.log('Migration 27 aplicada:', migrationOk, migrationOk ? '' : `(${rpc.message})`)

// 2. Deploy com token novo? (evento ignorado não altera nada)
const probe = await fetch(WEBHOOK, { method: 'POST', headers: { 'Content-Type': 'application/json', 'asaas-access-token': env.ASAAS_WEBHOOK_TOKEN }, body: JSON.stringify({ event: 'PAYMENT_CREATED', payment: { id: 'probe' } }) })
const deployOk = probe.status === 200
console.log('Webhook aceita token novo:', deployOk, `(HTTP ${probe.status})`)

if (!send) process.exit(0)
if (!migrationOk || !deployOk) { console.log('Pré-requisitos não atendidos. Abortado.'); process.exit(1) }

// 3. Busca o pagamento real no Asaas e reenvia
let token = env.ASAAS_ACCESS_TOKEN; if (!token.startsWith('$')) token = '$' + token
const payment = await fetch(`${env.ASAAS_API_URL || 'https://api.asaas.com/v3'}/payments/${paymentId}`, { headers: { access_token: token } }).then(r => r.json())
console.log('Pagamento:', payment.id, payment.status, payment.externalReference)
const res = await fetch(WEBHOOK, { method: 'POST', headers: { 'Content-Type': 'application/json', 'asaas-access-token': env.ASAAS_WEBHOOK_TOKEN }, body: JSON.stringify({ id: `manual_replay_${Date.now()}`, event: 'PAYMENT_RECEIVED', payment }) })
console.log('Resposta webhook:', res.status, await res.text())
