import assert from 'node:assert/strict'
import test from 'node:test'
import ExcelJS from 'exceljs'
import { formatDateTimeBRT, formatLocalDateBR, maskCPF } from '../src/lib/formatters'
import {
  buildExportFilename,
  canExportClientsRole,
  computeClientExportSummary,
  filterClientsForExport,
  normalizeClientRecord,
  sanitizeSpreadsheetCell,
  type ExportClientRecord,
  type ExportMetadata,
  type SalonExportContext,
} from '../src/lib/export/clients-data'
import { generateClientsExcelBuffer } from '../src/lib/export/clients-excel'
import { generateClientsPdfBuffer } from '../src/lib/export/clients-pdf'

function buildSampleSalon(): SalonExportContext {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    name: 'Studio Bela Brasil',
    cnpj: '12345678000195',
    phone: '11987654321',
    city: 'São Paulo',
    state: 'SP',
    logoUrl: null,
  }
}

function buildSampleClients(): ExportClientRecord[] {
  return [
    normalizeClientRecord({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      salon_id: '11111111-1111-4111-8111-111111111111',
      name: 'Maria Conceição',
      email: 'maria@exemplo.com.br',
      phone: '11999998888',
      cpf: '12345678901',
      birth_date: '1990-01-15',
      gender: 'F',
      status: 'active',
      is_vip: true,
      total_visits: 5,
      total_spent: 1250.5,
      last_visit_at: '2026-11-25T15:00:00Z',
      created_at: '2026-01-10T10:00:00Z',
      address_city: 'São Paulo',
      address_state: 'SP',
      address_zipcode: '01310-100',
      notes: 'Preferência por coloração sem amônia',
    }),
    normalizeClientRecord({
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      salon_id: '11111111-1111-4111-8111-111111111111',
      name: '=HYPERLINK("https://evil.test","Clique")',
      email: '+malicioso@teste.com',
      phone: '21988887777',
      cpf: '98765432100',
      birth_date: '1988-07-03',
      gender: 'M',
      status: 'blocked',
      is_vip: false,
      total_visits: 2,
      total_spent: 300,
      last_visit_at: '2026-03-01T12:00:00Z',
      created_at: '2025-12-01T12:00:00Z',
      address_city: 'Rio de Janeiro',
      address_state: 'RJ',
      zip_code: '20040-002',
    }),
  ]
}

test('Brazilian date, BRT time and LGPD CPF masking prevent UTC day-shift leaks', () => {
  assert.equal(formatLocalDateBR('1990-01-15'), '15/01/1990')
  assert.equal(formatLocalDateBR('1995-05-10'), '10/05/1995')

  const brtLabel = formatDateTimeBRT(new Date('2026-12-04T23:30:00Z'))
  assert.match(brtLabel, /04\/12\/2026.*20:30.*\(BRT\)/)

  assert.equal(maskCPF('12345678901'), '***.456.789-**')
  assert.equal(maskCPF('123.456.789-01'), '***.456.789-**')
  assert.equal(maskCPF(null), '-')
})

test('RBAC helper restricts export to management roles only', () => {
  for (const role of ['superadmin', 'owner', 'admin', 'manager']) {
    assert.equal(canExportClientsRole(role), true, `${role} should be permitted`)
  }
  for (const role of ['receptionist', 'professional', 'employee', 'support', 'viewer', '', null, undefined]) {
    assert.equal(canExportClientsRole(role), false, `${String(role)} must be denied`)
  }
})

test('sanitizeSpreadsheetCell neutralizes OWASP formula injection payloads', () => {
  assert.equal(sanitizeSpreadsheetCell('=SUM(A1:A10)'), "'=SUM(A1:A10)")
  assert.equal(sanitizeSpreadsheetCell('+cmd|"/C calc"!A0'), "'+cmd|\"/C calc\"!A0")
  assert.equal(sanitizeSpreadsheetCell('-2+3'), "'-2+3")
  assert.equal(sanitizeSpreadsheetCell('@HYPERLINK("http://evil")'), "'@HYPERLINK(\"http://evil\")")
  assert.equal(sanitizeSpreadsheetCell('\t=1+1'), "'=1+1")
  assert.equal(sanitizeSpreadsheetCell('  =1+1'), "'=1+1")
  assert.equal(sanitizeSpreadsheetCell('Maria\nSilva'), 'Maria Silva')
  assert.equal(sanitizeSpreadsheetCell(null), '-')
  assert.equal(sanitizeSpreadsheetCell('   '), '-')
})

test('filterClientsForExport and computeClientExportSummary segment Brazilian CRM data accurately', () => {
  const clients = buildSampleClients()
  const refDate = new Date('2026-12-04T22:00:00Z')

  assert.equal(filterClientsForExport(clients, 'all', '', refDate).length, 2)
  assert.equal(filterClientsForExport(clients, 'vip', '', refDate).length, 1)
  assert.equal(filterClientsForExport(clients, 'churn_risk', '', refDate).length, 1)
  assert.equal(filterClientsForExport(clients, 'filtered', '999998888', refDate).length, 1)
  assert.equal(filterClientsForExport(clients, 'filtered', 'Rio', refDate).length, 1)

  const summary = computeClientExportSummary(clients, refDate)
  assert.equal(summary.totalClients, 2)
  assert.equal(summary.vipCount, 1)
  assert.equal(summary.activeCount, 1)
  assert.equal(summary.blockedCount, 1)
  assert.equal(summary.churnRiskCount, 1)
  assert.equal(summary.retentionRate, 50)
  assert.equal(summary.totalVisits, 7)
  assert.equal(summary.totalRevenue, 1550.5)

  const file = buildExportFilename('Studio Bela São Paulo', 'xlsx', 'vip', refDate)
  assert.equal(file, 'clientes-studio-bela-sao-paulo-vip-2026-12-04.xlsx')
})

test('generateClientsExcelBuffer creates valid OOXML workbook with sanitized cells and LGPD masking', async () => {
  const clients = buildSampleClients()
  const salon = buildSampleSalon()
  const meta: ExportMetadata = {
    generatedAt: new Date('2026-12-04T22:00:00Z'),
    generatedByName: 'Andre Gestor',
    generatedByEmail: 'gestor@poderosaagenda.com.br',
    generatedByRole: 'owner',
    scope: 'all',
    maskSensitiveData: true,
  }

  const buffer = await generateClientsExcelBuffer(clients, salon, meta)
  assert.equal(buffer[0], 0x50)
  assert.equal(buffer[1], 0x4b)

  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(buffer as unknown as Parameters<typeof workbook.xlsx.load>[0])

  assert.equal(workbook.worksheets.length, 2)
  assert.equal(workbook.worksheets[0].name, 'Resumo Executivo')
  assert.equal(workbook.worksheets[1].name, 'Base de Clientes')

  const baseSheet = workbook.worksheets[1]
  // Row 5 = first client (Maria Conceição)
  assert.equal(baseSheet.getRow(5).getCell(2).value, 'Maria Conceição')
  assert.equal(baseSheet.getRow(5).getCell(5).value, '***.456.789-**')
  assert.equal(baseSheet.getRow(5).getCell(6).value, '15/01/1990')
  assert.equal(baseSheet.getRow(5).getCell(12).value, 5)
  assert.equal(baseSheet.getRow(5).getCell(13).value, 1250.5)

  // Row 6 = second client with OWASP injection payloads
  assert.equal(baseSheet.getRow(6).getCell(2).value, '\'=HYPERLINK("https://evil.test","Clique")')
  assert.equal(baseSheet.getRow(6).getCell(4).value, '\'+malicioso@teste.com')

  // Unmasked mode preserves full CPF when authorized
  const unmaskedBuf = await generateClientsExcelBuffer(clients, salon, {
    ...meta,
    maskSensitiveData: false,
  })
  const unmaskedWb = new ExcelJS.Workbook()
  await unmaskedWb.xlsx.load(unmaskedBuf as unknown as Parameters<typeof unmaskedWb.xlsx.load>[0])
  assert.equal(unmaskedWb.worksheets[1].getRow(5).getCell(5).value, '123.456.789-01')
})

test('generateClientsPdfBuffer generates valid multi-page branded PDF document', async () => {
  const baseClients = buildSampleClients()
  const manyClients: ExportClientRecord[] = []
  for (let i = 0; i < 28; i++) {
    const src = baseClients[i % 2]
    manyClients.push({
      ...src,
      id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
      code: `CLI-${String(i + 1).padStart(8, '0')}`,
      name: `${src.name} ${i + 1}`,
    })
  }

  const pdfBuffer = await generateClientsPdfBuffer(manyClients, buildSampleSalon(), {
    generatedAt: new Date('2026-12-04T22:00:00Z'),
    generatedByName: 'Andre Gestor',
    generatedByEmail: 'gestor@poderosaagenda.com.br',
    generatedByRole: 'owner',
    scope: 'all',
    maskSensitiveData: true,
  })

  assert.equal(pdfBuffer.subarray(0, 5).toString('ascii'), '%PDF-')
  assert.ok(pdfBuffer.length > 2000, 'PDF buffer should contain multi-page executive layout')

  const pdfLatin1 = pdfBuffer.toString('latin1')
  const renderedPages = pdfLatin1.match(/\/Type \/Page(?!s)\b/g) ?? []
  assert.equal(renderedPages.length, 2, '28 clients must fit cleanly into exactly 2 landscape pages')
})
