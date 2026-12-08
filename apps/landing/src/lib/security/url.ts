import { lookup } from 'node:dns/promises'
import http from 'node:http'
import https from 'node:https'
import { isIP } from 'node:net'

const PRIVATE_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata.google.internal',
  'metadata',
  'kubernetes.default.svc',
])

export interface ResolvedWebhookAddress {
  address: string
  family: 4 | 6
}

/**
 * Checks whether an IPv4 address falls inside private, loopback, link-local, or reserved ranges.
 */
export function isPrivateOrReservedIPv4(ip: string): boolean {
  const parts = ip.split('.')
  if (parts.length !== 4 || parts.some((p) => !/^\d{1,3}$/.test(p))) {
    return true
  }
  const nums = parts.map(Number)
  if (nums.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true
  }
  const [a, b, c] = nums
  if (a === 0) return true // 0.0.0.0/8
  if (a === 10) return true // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true // 100.64.0.0/10 CGNAT
  if (a === 127) return true // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true // 192.0.0.0/24 IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return true // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 168) return true // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return true // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true // multicast / reserved
  return false
}

function groupsToIPv4(highGroup: number, lowGroup: number): string {
  return `${(highGroup >> 8) & 0xff}.${highGroup & 0xff}.${(lowGroup >> 8) & 0xff}.${lowGroup & 0xff}`
}

/**
 * Expands any valid IPv6 literal (compressed `::`, hex, or trailing dotted IPv4)
 * into 8 16-bit integer groups [g0..g7]. Returns null if malformed.
 */
export function expandIPv6Groups(raw: string): number[] | null {
  let clean = raw.trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0]
  if (!clean) return null

  // Convert trailing dotted-quad IPv4 (e.g. ::ffff:127.0.0.1) into 2 hex groups
  if (clean.includes('.')) {
    const lastColon = clean.lastIndexOf(':')
    if (lastColon === -1) return null
    const v4Candidate = clean.slice(lastColon + 1)
    if (isIP(v4Candidate) !== 4) return null
    const octets = v4Candidate.split('.').map(Number)
    const gHigh = ((octets[0] << 8) | octets[1]).toString(16)
    const gLow = ((octets[2] << 8) | octets[3]).toString(16)
    clean = `${clean.slice(0, lastColon)}:${gHigh}:${gLow}`
  }

  const doubleColonParts = clean.split('::')
  if (doubleColonParts.length > 2) return null

  const parseSide = (side: string): number[] | null => {
    if (!side) return []
    const tokens = side.split(':')
    const out: number[] = []
    for (const tok of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(tok)) return null
      out.push(Number.parseInt(tok, 16))
    }
    return out
  }

  if (doubleColonParts.length === 1) {
    const groups = parseSide(doubleColonParts[0])
    return groups && groups.length === 8 ? groups : null
  }

  const left = parseSide(doubleColonParts[0])
  const right = parseSide(doubleColonParts[1])
  if (!left || !right) return null
  const missing = 8 - (left.length + right.length)
  if (missing < 1) return null

  return [...left, ...new Array<number>(missing).fill(0), ...right]
}

/**
 * Checks whether an IPv6 address is loopback, unique-local, link-local, documentation,
 * NAT64/6to4/Teredo tunnel, or IPv4-mapped/compatible private (including WHATWG hex form ::ffff:7f00:1).
 */
export function isPrivateOrReservedIPv6(ip: string): boolean {
  const groups = expandIPv6Groups(ip)
  if (!groups) return true

  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups

  // ::/128 unspecified & ::1/128 loopback & ::/96 IPv4-compatible
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    if (g6 === 0 && (g7 === 0 || g7 === 1)) return true
    return isPrivateOrReservedIPv4(groupsToIPv4(g6, g7))
  }

  // ::ffff:0:0/96 IPv4-mapped IPv6 (both ::ffff:127.0.0.1 and ::ffff:7f00:1)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return isPrivateOrReservedIPv4(groupsToIPv4(g6, g7))
  }

  // ::ffff:0:0:0/96 IPv4-translated IPv6 (RFC 2765)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
    return isPrivateOrReservedIPv4(groupsToIPv4(g6, g7))
  }

  // 64:ff9b::/96 NAT64 well-known prefix & 64:ff9b:1::/48 local-use NAT64
  if (g0 === 0x0064 && g1 === 0xff9b) {
    if (g2 === 0x0001) return true
    return isPrivateOrReservedIPv4(groupsToIPv4(g6, g7))
  }

  // 100::/64 discard-only address block (RFC 6666)
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) {
    return true
  }

  // 2001::/32 Teredo, 2001:2::/48 benchmarking, 2001:db8::/32 documentation
  if (g0 === 0x2001) {
    if (g1 === 0x0000) return true // Teredo
    if (g1 === 0x0002 && g2 === 0) return true // Benchmarking
    if (g1 === 0x0db8) return true // Documentation
  }

  // 2002::/16 6to4 tunneling (embedded IPv4 in g1, g2)
  if (g0 === 0x2002) {
    return isPrivateOrReservedIPv4(groupsToIPv4(g1, g2))
  }

  // fc00::/7 Unique Local Addresses (ULA)
  if ((g0 & 0xfe00) === 0xfc00) return true

  // fe80::/10 Link-Local & fec0::/10 deprecated Site-Local
  if ((g0 & 0xffc0) === 0xfe80 || ((g0 & 0xffc0) === 0xfec0)) return true

  // ff00::/8 Multicast
  if ((g0 & 0xff00) === 0xff00) return true

  return false
}

export function isPrivateOrReservedIP(ip: string): boolean {
  const clean = ip.trim().replace(/^\[|\]$/g, '').split('%')[0]
  const version = isIP(clean)
  if (version === 4) return isPrivateOrReservedIPv4(clean)
  if (version === 6) return isPrivateOrReservedIPv6(clean)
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

  // Block integer/octal/hex single-label numeric hostnames (e.g. 2130706433 or 0x7f000001)
  if (/^(0x[0-9a-f]+|\d+)$/i.test(hostname)) {
    return { valid: false, reason: 'Endereços IP numéricos não padronizados não são permitidos.' }
  }

  if (isIP(hostname) !== 0 || hostname.includes(':')) {
    if (isPrivateOrReservedIP(hostname)) {
      return { valid: false, reason: 'Endereços IP privados ou reservados não são permitidos.' }
    }
  }

  return { valid: true, url: parsed }
}

/**
 * Performs DNS resolution check before outbound requests and returns the validated
 * public IP list so callers can pin the socket connection (eliminating DNS-rebinding TOCTOU).
 */
export async function validateWebhookDestinationWithDns(
  rawUrl: string
): Promise<
  | { valid: true; url: URL; resolvedAddresses: ResolvedWebhookAddress[] }
  | { valid: false; reason: string }
> {
  const staticCheck = validateSafeWebhookUrl(rawUrl)
  if (!staticCheck.valid) return staticCheck

  const hostname = staticCheck.url.hostname.replace(/^\[|\]$/g, '')
  const literalVersion = isIP(hostname)
  if (literalVersion === 4 || literalVersion === 6) {
    return {
      valid: true,
      url: staticCheck.url,
      resolvedAddresses: [{ address: hostname, family: literalVersion }],
    }
  }

  try {
    const records = await lookup(hostname, { all: true })
    if (!records || records.length === 0) {
      return { valid: false, reason: 'Host do webhook não pôde ser resolvido.' }
    }

    const resolvedAddresses: ResolvedWebhookAddress[] = []
    for (const record of records) {
      if (
        (record.family !== 4 && record.family !== 6) ||
        isPrivateOrReservedIP(record.address)
      ) {
        return {
          valid: false,
          reason: 'O domínio resolve para um endereço IP privado ou reservado.',
        }
      }
      resolvedAddresses.push({
        address: record.address,
        family: record.family,
      })
    }

    return { valid: true, url: staticCheck.url, resolvedAddresses }
  } catch {
    return { valid: false, reason: 'Falha ao validar DNS do destino do webhook.' }
  }
}

/**
 * Sends an outbound HTTPS/HTTP POST pinned strictly to the pre-validated public IP
 * (eliminates DNS Rebinding TOCTOU, disables redirects, enforces TLS SNI/hostname
 * verification, and caps response body reads at 8 KB to prevent memory exhaustion).
 */
export function postPinnedWebhookJson(params: {
  url: URL
  pinnedAddress: ResolvedWebhookAddress
  headers: Record<string, string>
  body: string
  timeoutMs?: number
}): Promise<{ status: number; ok: boolean; bodyPreview: string }> {
  const { url, pinnedAddress, headers, body, timeoutMs = 5000 } = params
  const isHttps = url.protocol === 'https:'
  const transport = isHttps ? https : http
  const cleanHostname = url.hostname.replace(/^\[|\]$/g, '')
  const bodyBuffer = Buffer.from(body, 'utf8')
  const maxPreviewBytes = 8 * 1024

  return new Promise((resolve, reject) => {
    const req = transport.request(
      {
        protocol: url.protocol,
        hostname: cleanHostname,
        port: url.port ? Number(url.port) : isHttps ? 443 : 80,
        path: `${url.pathname}${url.search}`,
        method: 'POST',
        headers: {
          ...headers,
          'Content-Length': String(bodyBuffer.byteLength),
          Host: url.host,
        },
        servername: isIP(cleanHostname) === 0 ? cleanHostname : undefined,
        timeout: timeoutMs,
        lookup: (_hostname, options, callback) => {
          const allRequested =
            typeof options === 'object' && options !== null && 'all' in options && Boolean(options.all)
          if (allRequested) {
            ;(callback as (err: NodeJS.ErrnoException | null, addresses: ResolvedWebhookAddress[]) => void)(
              null,
              [pinnedAddress]
            )
            return
          }
          ;(callback as (err: NodeJS.ErrnoException | null, address: string, family: number) => void)(
            null,
            pinnedAddress.address,
            pinnedAddress.family
          )
        },
      },
      (res) => {
        const chunks: Buffer[] = []
        let collected = 0

        res.on('data', (chunk: Buffer) => {
          if (collected < maxPreviewBytes) {
            const slice = chunk.subarray(0, maxPreviewBytes - collected)
            chunks.push(slice)
            collected += slice.byteLength
          } else {
            // Drain excess data safely without buffering unbounded bytes in RAM
            res.resume()
          }
        })

        res.on('end', () => {
          const status = res.statusCode ?? 0
          resolve({
            status,
            ok: status >= 200 && status < 300,
            bodyPreview: Buffer.concat(chunks).toString('utf8').slice(0, 500),
          })
        })

        res.on('error', reject)
      }
    )

    req.on('timeout', () => {
      req.destroy(new Error(`Webhook request timed out after ${timeoutMs}ms`))
    })
    req.on('error', reject)
    req.write(bodyBuffer)
    req.end()
  })
}
