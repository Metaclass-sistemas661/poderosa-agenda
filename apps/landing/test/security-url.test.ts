import test from 'node:test'
import assert from 'node:assert/strict'
import {
  isPrivateOrReservedIP,
  validateSafeWebhookUrl,
} from '../src/lib/security/url'
import { resolveCanonicalPublicSiteUrl } from '../src/lib/site-url'

test('isPrivateOrReservedIP identifies loopback, link-local, RFC1918 and IPv6 ULA', () => {
  const blocked = [
    '127.0.0.1',
    '127.255.0.1',
    '10.0.0.1',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.100',
    '169.254.169.254',
    '0.0.0.0',
    '100.64.0.1',
    '::1',
    'fe80::1',
    'fc00::1',
    'fd12:3456::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:169.254.169.254',
    '::ffff:a9fe:a9fe',
    '0:0:0:0:0:ffff:10.0.0.1',
    '64:ff9b::127.0.0.1',
    '64:ff9b:1::1',
    '2002:7f00:1::1',
    '2001:0000::1',
    '2001:db8::1',
  ]

  for (const ip of blocked) {
    assert.equal(isPrivateOrReservedIP(ip), true, `Expected ${ip} to be blocked`)
  }

  assert.equal(isPrivateOrReservedIP('8.8.8.8'), false)
  assert.equal(isPrivateOrReservedIP('1.1.1.1'), false)
  assert.equal(isPrivateOrReservedIP('2001:4860:4860::8888'), false)
})

test('validateSafeWebhookUrl rejects SSRF vectors and unsafe schemes', () => {
  const unsafeUrls = [
    'http://localhost:3000/hook',
    'https://localhost/hook',
    'http://127.0.0.1/hook',
    'http://169.254.169.254/latest/meta-data/',
    'http://metadata.google.internal/computeMetadata/v1/',
    'http://192.168.0.10/admin',
    'https://[::ffff:127.0.0.1]/hook',
    'https://[::ffff:169.254.169.254]/latest/meta-data/',
    'https://[0:0:0:0:0:ffff:10.0.0.1]/internal',
    'https://[64:ff9b::127.0.0.1]/nat64',
    'https://[2002:7f00:1::1]/6to4',
    'https://[2001:0000::1]/teredo',
    'https://2130706433/decimal-ip',
    'https://0x7f000001/hex-ip',
    'https://user:pass@example.com/hook',
    'ftp://example.com/file',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'not-a-url',
  ]

  for (const rawUrl of unsafeUrls) {
    const res = validateSafeWebhookUrl(rawUrl)
    assert.equal(res.valid, false, `Expected ${rawUrl} to fail`)
  }

  const ok = validateSafeWebhookUrl('https://webhooks.cliente.com.br/poderosa')
  assert.equal(ok.valid, true)
})

test('resolveCanonicalPublicSiteUrl prevents localhost:3001 from leaking into outbound emails', () => {
  assert.equal(resolveCanonicalPublicSiteUrl('http://localhost:3001'), 'https://poderosaagenda.com.br')
  assert.equal(resolveCanonicalPublicSiteUrl('http://127.0.0.1:3001/'), 'https://poderosaagenda.com.br')
  assert.equal(resolveCanonicalPublicSiteUrl(''), 'https://poderosaagenda.com.br')
  assert.equal(
    resolveCanonicalPublicSiteUrl('https://poderosaagenda.com.br/'),
    'https://poderosaagenda.com.br'
  )
})
