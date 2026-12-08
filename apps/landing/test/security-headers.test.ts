import test from 'node:test'
import assert from 'node:assert/strict'
import { analyzeSecurityHeaders, buildCSP, getSecurityHeaders } from '../src/lib/security/headers'

test('buildCSP enforces script-src-attr none and pins exact Supabase project host', () => {
  const previousUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://myprojectref.supabase.co'

  try {
    const csp = buildCSP()
    assert.ok(csp.includes("script-src-attr 'none'"))
    assert.ok(csp.includes('https://myprojectref.supabase.co'))
    assert.ok(csp.includes('wss://myprojectref.supabase.co'))
    assert.ok(!csp.includes('*.supabase.co'), 'Must not include wildcard *.supabase.co when project URL is set')

    const nonceCsp = buildCSP({ nonce: 'abc123nonce' })
    assert.ok(nonceCsp.includes("'nonce-abc123nonce'"))
    assert.ok(!nonceCsp.includes("script-src 'self' 'unsafe-inline'"))

    const analysis = analyzeSecurityHeaders(getSecurityHeaders())
    assert.ok(analysis.score >= 90)
  } finally {
    if (previousUrl === undefined) {
      delete process.env.NEXT_PUBLIC_SUPABASE_URL
    } else {
      process.env.NEXT_PUBLIC_SUPABASE_URL = previousUrl
    }
  }
})
