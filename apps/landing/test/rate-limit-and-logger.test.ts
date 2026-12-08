import test from 'node:test'
import assert from 'node:assert/strict'
import {
  checkRateLimit,
  clearRateLimitStore,
  extractTrustedClientIP,
  resetRateLimit,
} from '../src/lib/rate-limit/index'
import { sanitizeLogValue } from '../src/lib/observability/logger'

test('checkRateLimit enforces limit and resets cleanly', () => {
  clearRateLimitStore()
  const config = {
    identifier: 'test-auth',
    limit: 3,
    windowSizeSeconds: 60,
  }
  const client = { ip: '198.51.100.10' }

  assert.equal(checkRateLimit(config, client).success, true)
  assert.equal(checkRateLimit(config, client).success, true)
  const third = checkRateLimit(config, client)
  assert.equal(third.success, true)
  assert.equal(third.remaining, 0)

  const blocked = checkRateLimit(config, client)
  assert.equal(blocked.success, false)
  assert.ok((blocked.retryAfter || 0) >= 1)

  resetRateLimit(config, client)
  assert.equal(checkRateLimit(config, client).success, true)
  clearRateLimitStore()
})

test('sanitizeLogValue redacts secrets, PII, embedded bearer tokens and circular objects', () => {
  const circular: Record<string, unknown> = { ok: true }
  circular.self = circular

  const sanitized = sanitizeLogValue({
    email: 'owner@salao.com',
    password: 'SuperSecretPassword!',
    token: 'eyJhbGciOiJIUzI1NiJ9',
    nested: {
      authorization: 'Bearer my-secret-jwt-token',
      message: 'Failed calling https://api.test/hook?token=supersecret123 with Bearer xyz123456',
    },
    circular,
  }) as Record<string, any>

  assert.equal(sanitized.email, 'o***@salao.com')
  assert.equal(sanitized.password, '[REDACTED]')
  assert.equal(sanitized.token, '[REDACTED]')
  assert.equal(sanitized.nested.authorization, '[REDACTED]')
  assert.ok(!sanitized.nested.message.includes('supersecret123'))
  assert.ok(!sanitized.nested.message.includes('xyz123456'))
  assert.equal(sanitized.circular.self, '[CIRCULAR]')
})

test('extractTrustedClientIP resists spoofed X-Forwarded-For and unverified CF-Connecting-IP', () => {
  const spoofedHeaders = new Headers({
    'cf-connecting-ip': '198.51.100.250',
    'x-real-ip': '198.51.100.251',
    'x-forwarded-for': '1.1.1.1, 8.8.4.4, 203.0.113.55, 35.191.12.34',
  })

  // Must ignore client-injected 1.1.1.1 / 8.8.4.4 / cf-connecting-ip and skip GCLB 35.191.12.34
  assert.equal(extractTrustedClientIP(spoofedHeaders, { trustCloudflare: false }), '203.0.113.55')

  // Explicit hop count override
  assert.equal(
    extractTrustedClientIP(spoofedHeaders, { trustCloudflare: false, trustedProxyHops: 2 }),
    '203.0.113.55'
  )

  // Explicit Cloudflare mode trusts CF-Connecting-IP
  assert.equal(
    extractTrustedClientIP(spoofedHeaders, { trustCloudflare: true }),
    '198.51.100.250'
  )
})
