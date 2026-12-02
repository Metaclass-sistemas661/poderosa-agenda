// Probe seguro: envia evento ignorado (PAYMENT_CREATED) ao endpoint de produção.
import fs from 'node:fs'
const env = Object.fromEntries(fs.readFileSync(new URL('../.env.local', import.meta.url), 'utf8').split(/\r?\n/).filter(l => l.includes('=') && !l.startsWith('#')).map(l => { const i = l.indexOf('='); return [l.slice(0, i).trim(), l.slice(i + 1).trim().replace(/^["']|["']$/g, '')] }))
const url = 'https://poderosaagenda.com.br/api/webhooks/asaas'
const body = JSON.stringify({ event: 'PAYMENT_CREATED', payment: { id: 'probe' } })
for (const [label, headers] of [['sem token', {}], ['token local', { 'asaas-access-token': env.ASAAS_WEBHOOK_TOKEN }]]) {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body, redirect: 'manual' })
  console.log(label, '->', r.status, r.headers.get('location') || '', (await r.text()).slice(0, 200))
}
