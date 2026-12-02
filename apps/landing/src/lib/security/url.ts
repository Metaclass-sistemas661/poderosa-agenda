import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'

const PRIVATE_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata.google.internal',
  'metadata',
  'kubernetes.default.svc',
])

/**
 * Checks whether an IPv4 address falls inside private, loopback, link-local, or reserved ranges.
 */
export function isPrivateOrReservedIPv4(ip: string): boolean {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true
  }
  const [a, b] = parts
  if (a === 0) return true // 0.0.0.0/8
  if (a === 10) return true // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true // 100.64.0.0/10 CGNAT
  if (a === 127) return true // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true // 172.16.0.0/12
  if (a === 192 && b === 168) return true // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true // 198.18.0.0/15 benchmarking
  if (a >= 224) return true // multicast / reserved
  return false
}

/**
 * Checks whether an IPv6 address is loopback, unique-local, link-local, or IPv4-mapped private.
 */
export function isPrivateOrReservedIPv6(ip: string): boolean {
  const normalized = ip.toLowerCase().split('%')[0]
  if (normalized === '::' || normalized === '::1') return true
  if (normalized.startsWith('fe80:') || normalized.startsWith('fc') || normalized.startsWith('fd')) {
    return true
  }
  const mappedPrefix = '::ffff:'
  if (normalized.startsWith(mappedPrefix)) {
    const v4Part = normalized.slice(mappedPrefix.length)
    if (isIP(v4Part) === 4) {
      return isPrivateOrReservedIPv4(v4Part)
    }
  }
  return false
}

export function isPrivateOrReservedIP(ip: string): boolean {
  const version = isIP(ip)
  if (version === 4) return isPrivateOrReservedIPv4(ip)
  if (version === 6) return isPrivateOrReservedIPv6(ip)
  return true
}

/**
 * Validates static syntax and host safety for outbound webhook URLs (anti-SSRF).
 */
export function validateSafeWebhookUrl(
  rawUrl: string,
  options: { allowHttpInDev?: boolean } = {}
): { valid: true; url: URL } | { valid: false; reason: string } {
  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    return { valid: false, reason: 'URL de webhook inválida.' }
  }

  const allowHttp = options.allowHttpInDev && process.env.NODE_ENV !== 'production'
  if (parsed.protocol !== 'https:' && !(allowHttp && parsed.protocol === 'http:')) {
    return { valid: false, reason: 'Apenas URLs HTTPS são permitidas para webhooks.' }
  }

  if (parsed.username || parsed.password) {
    return { valid: false, reason: 'Credenciais embutidas na URL não são permitidas.' }
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (
    !hostname ||
    PRIVATE_HOSTNAMES.has(hostname) ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal') ||
    hostname.endsWith('.localhost')
  ) {
    return { valid: false, reason: 'Destino interno ou reservado não permitido.' }
  }

  if (isIP(hostname) !== 0 && isPrivateOrReservedIP(hostname)) {
    return { valid: false, reason: 'Endereços IP privados ou reservados não são permitidos.' }
  }

  return { valid: true, url: parsed }
}

/**
 * Performs DNS resolution check before outbound requests to mitigate DNS-rebinding SSRF.
 */
export async function validateWebhookDestinationWithDns(
  rawUrl: string
): Promise<{ valid: true; url: URL } | { valid: false; reason: string }> {
  const staticCheck = validateSafeWebhookUrl(rawUrl)
  if (!staticCheck.valid) return staticCheck

  const hostname = staticCheck.url.hostname.replace(/^\[|\]$/g, '')
  if (isIP(hostname) !== 0) {
    return staticCheck
  }

  try {
    const records = await lookup(hostname, { all: true })
    if (!records || records.length === 0) {
      return { valid: false, reason: 'Host do webhook não pôde ser resolvido.' }
    }
    for (const record of records) {
      if (isPrivateOrReservedIP(record.address)) {
        return { valid: false, reason: 'O domínio resolve para um endereço IP privado ou reservado.' }
      }
    }
    return staticCheck
  } catch {
    return { valid: false, reason: 'Falha ao validar DNS do destino do webhook.' }
  }
}
