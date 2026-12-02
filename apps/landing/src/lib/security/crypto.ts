import 'server-only'
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

/**
 * Constant-time string comparison using SHA-256 digests so length mismatches
 * never short-circuit timing.
 */
export function safeEqual(a: string, b: string): boolean {
  if (!a || !b) return false
  const digestA = createHash('sha256').update(a, 'utf8').digest()
  const digestB = createHash('sha256').update(b, 'utf8').digest()
  return timingSafeEqual(digestA, digestB)
}

/**
 * Generates a cryptographically secure random token using node:crypto CSPRNG.
 */
export function generateSecureToken(prefix = '', byteLength = 24): string {
  const randomPart = randomBytes(byteLength).toString('hex')
  return prefix ? `${prefix}${randomPart}` : randomPart
}

/**
 * Computes SHA-256 hex digest for API key lookups.
 */
export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

/**
 * Resolves the master credential encryption key without insecure hardcoded fallbacks.
 */
export function getCredentialsEncryptionKey(): string {
  const key = process.env.CREDENTIALS_ENCRYPTION_KEY || process.env.ENCRYPTION_KEY || ''
  if (!key || key.length < 32) {
    throw new Error(
      'CREDENTIALS_ENCRYPTION_KEY is missing or shorter than 32 characters. Configure it in environment secrets.'
    )
  }
  return key
}

function getOAuthStateSecret(): string {
  const secret =
    process.env.OAUTH_STATE_SECRET ||
    process.env.CREDENTIALS_ENCRYPTION_KEY ||
    process.env.ENCRYPTION_KEY ||
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    ''

  if (!secret) {
    throw new Error('Missing server secret for OAuth state signing.')
  }
  return secret
}

export interface SignedOAuthStatePayload {
  salonId: string
  userId: string
  nonce: string
  exp: number
}

/**
 * Signs an OAuth state payload with HMAC-SHA256 to prevent CSRF and tenant spoofing.
 */
export function signOAuthState(payload: SignedOAuthStatePayload): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const signature = createHmac('sha256', getOAuthStateSecret())
    .update(encoded)
    .digest('base64url')
  return `${encoded}.${signature}`
}

/**
 * Verifies signature and expiration of a signed OAuth state token.
 */
export function verifyOAuthState(token: string): SignedOAuthStatePayload | null {
  const parts = token.split('.')
  if (parts.length !== 2) return null

  const [encoded, providedSig] = parts
  if (!encoded || !providedSig) return null

  try {
    const expectedSig = createHmac('sha256', getOAuthStateSecret())
      .update(encoded)
      .digest('base64url')

    if (!safeEqual(providedSig, expectedSig)) {
      return null
    }

    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as SignedOAuthStatePayload
    if (
      !parsed ||
      typeof parsed.salonId !== 'string' ||
      typeof parsed.userId !== 'string' ||
      typeof parsed.nonce !== 'string' ||
      typeof parsed.exp !== 'number'
    ) {
      return null
    }

    if (Date.now() > parsed.exp) {
      return null
    }

    return parsed
  } catch {
    return null
  }
}
