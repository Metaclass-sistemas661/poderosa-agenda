// Cria um salão DEMO + admin (dono) exclusivamente em ambientes locais/homologação.
// Uso: ALLOW_DEMO_SEED=true node scripts/create-demo-salon-admin.mjs
import { readFileSync } from 'node:fs'
import { randomInt } from 'node:crypto'
import { createClient } from '@supabase/supabase-js'

const env = Object.fromEntries(
  readFileSync(new URL('../.env.local', import.meta.url), 'utf8')
    .split(/\r?\n/)
    .filter((l) => l.includes('=') && !l.trim().startsWith('#'))
    .map((l) => {
      const i = l.indexOf('=')
      return [l.slice(0, i).trim(), l.slice(i + 1).trim().replace(/^["']|["']$/g, '')]
    })
)

const siteUrl = (env.NEXT_PUBLIC_SITE_URL || '').toLowerCase()
const supabaseUrl = (env.NEXT_PUBLIC_SUPABASE_URL || '').toLowerCase()

if (
  process.env.NODE_ENV === 'production' ||
  siteUrl.includes('poderosaagenda.com.br') ||
  (!supabaseUrl.includes('localhost') && !supabaseUrl.includes('127.0.0.1') && process.env.ALLOW_DEMO_SEED !== 'true')
) {
  console.error(
    'BLOQUEADO POR SEGURANÇA: create-demo-salon-admin.mjs não pode ser executado contra o ambiente de produção.'
  )
  process.exit(1)
}

function generateStrongPassword(length = 16) {
  const sets = ['ABCDEFGHJKLMNPQRSTUVWXYZ', 'abcdefghijkmnpqrstuvwxyz', '23456789', '!@#$%*']
  const all = sets.join('')
  const chars = sets.map((s) => s[randomInt(s.length)])
  while (chars.length < length) chars.push(all[randomInt(all.length)])
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1)
    ;[chars[i], chars[j]] = [chars[j], chars[i]]
  }
  return chars.join('')
}

const supabase = createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
})

const EMAIL = 'demo.salao@poderosaagenda.test'
const PASSWORD = generateStrongPassword()

const { data: request, error: reqErr } = await supabase
  .from('access_requests')
  .insert({
    salon_name: 'Salão Demo',
    owner_name: 'Admin Demo',
    email: EMAIL,
    phone: '11999999999',
    city: 'São Paulo',
    state: 'SP',
    professionals: '1-3',
    message: '[DEMO] Conta de testes',
    status: 'awaiting_payment',
  })
  .select('id')
  .single()
if (reqErr) throw reqErr

const { data: auth, error: authErr } = await supabase.auth.admin.createUser({
  email: EMAIL,
  password: PASSWORD,
  email_confirm: true,
  user_metadata: { name: 'Admin Demo' },
  app_metadata: { role: 'admin' },
})
if (authErr) throw authErr

const { data: result, error: provErr } = await supabase.rpc('provision_tenant', {
  p_request_id: request.id,
  p_auth_user_id: auth.user.id,
  p_actor_id: auth.user.id,
})
if (provErr) {
  await supabase.auth.admin.deleteUser(auth.user.id)
  throw provErr
}

console.log('OK', result)
console.log(`Login criado (troca obrigatória no primeiro acesso): ${EMAIL}`)
console.log(`Senha temporária gerada: ${PASSWORD}`)
