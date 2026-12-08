// Reenvia e-mail de boas-vindas com link correto e nova senha.
// Uso: node scripts/resend-welcome-email.mjs <requestId>
import fs from 'node:fs'
import { randomInt } from 'node:crypto'
import { createClient } from '@supabase/supabase-js'
import { Resend } from 'resend'

const env = Object.fromEntries(
  fs.readFileSync(new URL('../.env.local', import.meta.url), 'utf8')
    .split(/\r?\n/).filter(l => l.includes('=') && !l.startsWith('#'))
    .map(l => { const i = l.indexOf('='); return [l.slice(0, i).trim(), l.slice(i + 1).trim().replace(/^["']|["']$/g, '')] })
)

const requestId = process.argv[2]
if (!requestId) { console.error('Uso: node resend-welcome-email.mjs <requestId>'); process.exit(1) }

const sb = createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } })
const resend = new Resend(env.RESEND_API_KEY)
function resolvePublicSiteUrl(raw) {
  try {
    const parsed = new URL((raw || '').trim())
    const host = parsed.hostname.toLowerCase()
    if (
      parsed.protocol === 'https:' &&
      host !== 'localhost' &&
      host !== '127.0.0.1' &&
      !host.endsWith('.local') &&
      !host.endsWith('.test')
    ) {
      return parsed.origin
    }
  } catch {
    // fallback below
  }
  return 'https://poderosaagenda.com.br'
}

const SITE = resolvePublicSiteUrl(env.NEXT_PUBLIC_SITE_URL)
const EMAIL_FROM = 'Poderosa Agenda <noreply@poderosaagenda.com.br>'

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function generateTemporaryPassword(length = 14) {
  const sets = ['ABCDEFGHJKLMNPQRSTUVWXYZ', 'abcdefghijkmnpqrstuvwxyz', '23456789', '!@#$%*']
  const all = sets.join('')
  const chars = sets.map(s => s[randomInt(s.length)])
  while (chars.length < length) chars.push(all[randomInt(all.length)])
  for (let i = chars.length - 1; i > 0; i--) { const j = randomInt(i + 1); [chars[i], chars[j]] = [chars[j], chars[i]] }
  return chars.join('')
}

// 1. Busca dados do request
const { data: request, error } = await sb.from('access_requests').select('*').eq('id', requestId).single()
if (error || !request) { console.error('Request não encontrado:', error); process.exit(1) }
if (!request.provisioned_user_id) { console.error('Usuário não foi provisionado.'); process.exit(1) }

console.log('Request:', request.salon_name, request.email, 'status:', request.status)

// 2. Gera nova senha e atualiza no Auth
const newPassword = generateTemporaryPassword()
const { error: pwErr } = await sb.auth.admin.updateUserById(request.provisioned_user_id, { password: newPassword })
if (pwErr) { console.error('Erro ao atualizar senha:', pwErr); process.exit(1) }
console.log('Senha redefinida com sucesso.')

// 3. Marca must_change_password = true
await sb.from('admin_users').update({ must_change_password: true }).eq('user_id', request.provisioned_user_id)

// 4. Envia e-mail com link correto (HTML inline simples, sem precisar do Next.js)
const loginUrl = escapeHtml(`${SITE.replace(/\/+$/, '')}/login`)
const safeOwnerName = escapeHtml(request.owner_name)
const safeSalonName = escapeHtml(request.salon_name)
const safePassword = escapeHtml(newPassword)
const html = `
<!DOCTYPE html>
<html lang="pt-BR">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
<body style="margin:0;padding:0;background-color:#f8fafc;font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f8fafc;padding:40px 0">
<tr><td align="center">
<table width="600" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:16px;overflow:hidden;box-shadow:0 4px 24px rgba(0,0,0,0.06)">
  <tr><td style="background:linear-gradient(135deg,#7c3aed,#a855f7);padding:32px 40px;text-align:center">
    <h1 style="color:#fff;margin:0;font-size:22px;letter-spacing:0.15em;text-transform:uppercase">PODEROSA AGENDA</h1>
  </td></tr>
  <tr><td style="padding:40px">
    <h2 style="color:#1e293b;margin:0 0 16px">🚀 Pagamento Confirmado!</h2>
    <p style="color:#475569;line-height:1.6;margin:0 0 24px">
      Olá, <strong>${safeOwnerName}</strong>! Seja muito bem-vindo(a), administrador(a) do salão <strong>${safeSalonName}</strong>!
    </p>
    <p style="color:#475569;line-height:1.6;margin:0 0 32px">
      O seu pagamento foi recebido com sucesso e seu ambiente exclusivo já foi provisionado.
    </p>
    <table width="100%" cellpadding="0" cellspacing="0" style="background:#f8fafc;border-radius:12px;border:1px solid #e2e8f0;padding:32px 24px;margin:0 0 24px">
      <tr><td style="text-align:center">
        <p style="color:#7c3aed;font-size:13px;font-weight:600;letter-spacing:0.05em;text-transform:uppercase;margin:0 0 24px">🔐 Credenciais de Acesso</p>
        <table style="margin:0 auto;border-collapse:collapse"><tr>
          <td style="background:#fff;border:1px solid #e2e8f0;border-radius:8px;padding:16px 32px;text-align:center">
            <p style="margin:0 0 8px;font-size:12px;color:#64748b;text-transform:uppercase;letter-spacing:0.05em">Senha Temporária</p>
            <p style="color:#0f172a;font-size:24px;font-weight:700;letter-spacing:0.1em;margin:0;font-family:monospace">${safePassword}</p>
          </td>
        </tr></table>
        <p style="color:#64748b;font-size:13px;margin:24px 0 0;text-align:center">
          O login é o e-mail para o qual recebeu esta mensagem
        </p>
      </td></tr>
    </table>
    <table width="100%" cellpadding="0" cellspacing="0" style="background:#fffbeb;border-radius:8px;border-left:4px solid #f59e0b;padding:16px 20px;margin:0 0 32px">
      <tr><td>
        <p style="color:#92400e;font-size:13px;margin:0;line-height:1.5">
          <strong>⚠️ Importante:</strong> Por segurança, o sistema exigirá que você cadastre uma <strong>nova senha</strong> logo no seu primeiro acesso.
        </p>
      </td></tr>
    </table>
    <table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
      <a href="${loginUrl}" style="display:inline-block;background:linear-gradient(135deg,#7c3aed,#a855f7);color:#fff;text-decoration:none;padding:16px 48px;border-radius:12px;font-weight:600;font-size:16px;letter-spacing:0.02em">
        Acessar meu Painel
      </a>
    </td></tr></table>
    <p style="color:#94a3b8;font-size:13px;margin:32px 0 0;text-align:center">
      Qualquer dúvida, responda este e-mail para falar com nosso suporte.
    </p>
  </td></tr>
  <tr><td style="background:#f1f5f9;padding:24px 40px;text-align:center">
    <p style="color:#94a3b8;font-size:12px;margin:0">© ${new Date().getFullYear()} Poderosa Agenda. Todos os direitos reservados.</p>
  </td></tr>
</table>
</td></tr></table>
</body></html>`

const result = await resend.emails.send({ from: EMAIL_FROM, to: request.email, subject: 'Bem-vindo(a) à Poderosa Agenda - Seu acesso foi liberado! 🎉', html })
if (result.error) { console.error('Erro ao enviar:', result.error); process.exit(1) }
console.log('E-mail reenviado com sucesso!', result.data?.id)
console.log(`Para: ${request.email}`)
console.log(`Link: ${loginUrl}`)
