import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildSearchOrClause,
  removeSpecialChars,
  sanitizeSearchTerm,
} from '../src/lib/search/security'
import {
  formatCNPJ,
  formatCPF,
  formatCurrency,
  formatPhone,
  toLocalISODate,
  validateCNPJ,
  validateCPF,
} from '../src/lib/formatters'

test('search security prevents PostgREST filter injection and invalid columns', () => {
  const payload = 'Maria%,id.neq.0000,(or.evil),{admin}--'
  const cleaned = removeSpecialChars(payload)
  assert.equal(cleaned.includes(','), false)
  assert.equal(cleaned.includes('('), false)
  assert.equal(cleaned.includes(')'), false)
  assert.equal(cleaned.includes('{'), false)
  assert.equal(cleaned.includes('}'), false)
  assert.equal(cleaned.includes('--'), false)

  const clause = buildSearchOrClause({
    term: 'João,id.neq.1',
    columns: ['name', 'email;drop', 'phone'],
  })
  assert.ok(clause)
  assert.equal(clause.includes('email;drop'), false)
  assert.equal(clause, 'name.ilike.%Joãoid.neq.1%,phone.ilike.%Joãoid.neq.1%')

  const escapedWildcards = sanitizeSearchTerm('100%_off')
  assert.equal(escapedWildcards, '100\\%\\_off')
})

test('formatters validate CPF/CNPJ and format local dates safely', () => {
  assert.equal(validateCPF('52998224725'), true)
  assert.equal(validateCPF('11111111111'), false)
  assert.equal(validateCPF('52998224726'), false)
  assert.equal(formatCPF('52998224725'), '529.982.247-25')

  assert.equal(validateCNPJ('11222333000181'), true)
  assert.equal(validateCNPJ('11222333000182'), false)
  assert.equal(formatCNPJ('11222333000181'), '11.222.333/0001-81')

  assert.equal(formatPhone('13996640359'), '(13) 99664-0359')
  assert.match(formatCurrency(49.9), /R\$\s?49,90/)

  const lateNight = new Date(2026, 7, 15, 23, 55, 0)
  assert.equal(toLocalISODate(lateNight), '2026-08-15')
})
