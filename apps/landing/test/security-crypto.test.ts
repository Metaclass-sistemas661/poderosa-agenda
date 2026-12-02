import test from 'node:test'
import assert from 'node:assert/strict'
import {
  generateSecureToken,
  getCredentialsEncryptionKey,
  safeEqual,
  sha256Hex,
  signOAuthState,
  verifyOAuthState,
} from '../src/lib/security/crypto'

test('safeEqual compares strings in constant time without length leak', () => {
  assert.equal(safeEqual('secret-token-123', 'secret-token-123'), true)
  assert.equal(safeEqual('secret-token-123', 'secret-token-124'), false)
  assert.equal(safeEqual('short', 'much-longer-token'), false)
})

test('generateSecureToken uses CSPRNG with deterministic prefix', () => {
  const t1 = generateSecureToken('whsec_', 24)
  const t2 = generateSecureToken('whsec_', 24)
  assert.ok(t1.startsWith('whsec_'))
  assert.ok(t2.startsWith('whsec_'))
  assert.notEqual(t1, t2)
  assert.ok(t1.length >= 38)
})

test('sha256Hex produces consistent lowercase 64-hex digest', () => {
  const hash = sha256Hex('api-key-test')
  assert.match(hash, /^[0-9a-f]{64}$/)
  assert.equal(hash, sha256Hex('api-key-test'))
})

test('getCredentialsEncryptionKey fails closed when absent or too short', () => {
  const prevCred = process.env.CREDENTIALS_ENCRYPTION_KEY
  const prevEnc = process.env.ENCRYPTION_KEY
  try {
    delete process.env.CREDENTIALS_ENCRYPTION_KEY
    delete process.env.ENCRYPTION_KEY
    assert.throws(() => getCredentialsEncryptionKey(), /CREDENTIALS_ENCRYPTION_KEY/)

    process.env.CREDENTIALS_ENCRYPTION_KEY = 'short'
    assert.throws(() => getCredentialsEncryptionKey(), /CREDENTIALS_ENCRYPTION_KEY/)

    process.env.CREDENTIALS_ENCRYPTION_KEY = 'a_valid_enterprise_master_key_32bytes!'
    assert.equal(getCredentialsEncryptionKey(), 'a_valid_enterprise_master_key_32bytes!')
  } finally {
    if (prevCred !== undefined) process.env.CREDENTIALS_ENCRYPTION_KEY = prevCred
    else delete process.env.CREDENTIALS_ENCRYPTION_KEY
    if (prevEnc !== undefined) process.env.ENCRYPTION_KEY = prevEnc
    else delete process.env.ENCRYPTION_KEY
  }
})

test('OAuth state signing verifies HMAC and rejects tampering or expiration', () => {
  const prevCred = process.env.CREDENTIALS_ENCRYPTION_KEY
  process.env.CREDENTIALS_ENCRYPTION_KEY = 'enterprise_test_signing_key_minimum_32_bytes'
  try {
    const token = signOAuthState({
      salonId: '11111111-1111-4111-8111-111111111111',
      userId: '22222222-2222-4222-8222-222222222222',
      nonce: 'gcal_test_nonce',
      exp: Date.now() + 60_000,
    })

    const decoded = verifyOAuthState(token)
    assert.ok(decoded)
    assert.equal(decoded.salonId, '11111111-1111-4111-8111-111111111111')
    assert.equal(decoded.nonce, 'gcal_test_nonce')

    // Tampered signature
    const [body, sig] = token.split('.')
    const tamperedSig = (sig[0] === 'a' ? 'b' : 'a') + sig.slice(1)
    assert.equal(verifyOAuthState(`${body}.${tamperedSig}`), null)

    // Expired state
    const expired = signOAuthState({
      salonId: '11111111-1111-4111-8111-111111111111',
      userId: '22222222-2222-4222-8222-222222222222',
      nonce: 'gcal_expired',
      exp: Date.now() - 1_000,
    })
    assert.equal(verifyOAuthState(expired), null)
  } finally {
    if (prevCred !== undefined) process.env.CREDENTIALS_ENCRYPTION_KEY = prevCred
    else delete process.env.CREDENTIALS_ENCRYPTION_KEY
  }
})
