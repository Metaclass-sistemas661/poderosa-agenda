import 'server-only'

import ExcelJS from 'exceljs'
import {
  computeClientExportSummary,
  formatCEP,
  formatClientCityState,
  formatClientDocument,
  formatClientPhoneDisplay,
  formatClientStatusLabel,
  formatDateTimeBRT,
  formatGenderLabel,
  formatLocalDateBR,
  formatSalonDocument,
  formatScopeLabel,
  sanitizePlainText,
  sanitizeSpreadsheetCell,
  type ExportClientRecord,
  type ExportMetadata,
  type SalonExportContext,
} from './clients-data'

const BRL_FORMAT = '"R$" #,##0.00'
const INT_FORMAT = '#,##0'

export async function generateClientsExcelBuffer(
  clients: ExportClientRecord[],
  salon: SalonExportContext,
  metadata: ExportMetadata
): Promise<Buffer> {
  const summary = computeClientExportSummary(clients, metadata.generatedAt)
  const generatedLabel = formatDateTimeBRT(metadata.generatedAt)
  const scopeLabel = formatScopeLabel(metadata.scope, metadata.searchTerm)
  const lgpdLabel = metadata.maskSensitiveData ? 'Ativa (CPF mascarado)' : 'Completa (CPF visível)'

  const workbook = new ExcelJS.Workbook()
  workbook.creator = 'Poderosa Agenda CRM'
  workbook.lastModifiedBy = sanitizePlainText(metadata.generatedByName, 'Sistema')
  workbook.company = sanitizePlainText(salon.name, 'Poderosa Agenda')
  workbook.created = metadata.generatedAt
  workbook.modified = metadata.generatedAt

  // =========================================================================
  // ABA 1: RESUMO EXECUTIVO
  // =========================================================================
  const summarySheet = workbook.addWorksheet('Resumo Executivo', {
    properties: { tabColor: { argb: 'FFDC2626' } },
    views: [{ showGridLines: true }],
    pageSetup: { paperSize: 9, orientation: 'portrait', fitToPage: true, fitToWidth: 1 },
  })

  summarySheet.columns = [
    { width: 32 },
    { width: 24 },
    { width: 28 },
    { width: 22 },
  ]

  summarySheet.mergeCells('A1:D1')
  const titleCell = summarySheet.getCell('A1')
  titleCell.value = `RELATÓRIO EXECUTIVO DE CLIENTES (CRM) — ${sanitizeSpreadsheetCell(salon.name).toUpperCase()}`
  titleCell.font = { name: 'Calibri', size: 14, bold: true, color: { argb: 'FFFFFFFF' } }
  titleCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } }
  titleCell.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 }
  summarySheet.getRow(1).height = 34

  summarySheet.mergeCells('A2:D2')
  const subCell = summarySheet.getCell('A2')
  subCell.value = `Emitido em ${generatedLabel} • Responsável: ${sanitizeSpreadsheetCell(metadata.generatedByName)} (${metadata.generatedByRole}) • LGPD: ${lgpdLabel}`
  subCell.font = { name: 'Calibri', size: 10, italic: true, color: { argb: 'FFFECACA' } }
  subCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF991B1B' } }
  subCell.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 }
  summarySheet.getRow(2).height = 22

  const infoRows: Array<[string, string, string, string]> = [
    [
      'Salão / Unidade',
      sanitizeSpreadsheetCell(salon.name),
      'CNPJ',
      sanitizeSpreadsheetCell(formatSalonDocument(salon.cnpj)),
    ],
    [
      'Localidade',
      sanitizeSpreadsheetCell(
        salon.city && salon.state ? `${salon.city} - ${salon.state.toUpperCase()}` : salon.city || '-'
      ),
      'Telefone do Salão',
      sanitizeSpreadsheetCell(formatClientPhoneDisplay(salon.phone)),
    ],
    [
      'Escopo Exportado',
      sanitizeSpreadsheetCell(scopeLabel),
      'Política LGPD',
      lgpdLabel,
    ],
  ]

  let rowIdx = 4
  for (const [k1, v1, k2, v2] of infoRows) {
    const r = summarySheet.getRow(rowIdx)
    r.values = [k1, v1, k2, v2]
    r.height = 20
    r.getCell(1).font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FF475569' } }
    r.getCell(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF8FAFC' } }
    r.getCell(3).font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FF475569' } }
    r.getCell(3).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF8FAFC' } }
    r.getCell(2).font = { name: 'Calibri', size: 10, color: { argb: 'FF0F172A' } }
    r.getCell(4).font = { name: 'Calibri', size: 10, color: { argb: 'FF0F172A' } }
    for (let col = 1; col <= 4; col++) {
      r.getCell(col).border = {
        top: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        right: { style: 'thin', color: { argb: 'FFE2E8F0' } },
      }
      r.getCell(col).alignment = { vertical: 'middle' }
    }
    rowIdx++
  }

  rowIdx += 1
  summarySheet.mergeCells(`A${rowIdx}:D${rowIdx}`)
  const kpiSectionHeader = summarySheet.getCell(`A${rowIdx}`)
  kpiSectionHeader.value = 'INDICADORES CONSOLIDADOS DA BASE EXPORTADA'
  kpiSectionHeader.font = { name: 'Calibri', size: 11, bold: true, color: { argb: 'FFFFFFFF' } }
  kpiSectionHeader.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E293B' } }
  kpiSectionHeader.alignment = { vertical: 'middle', indent: 1 }
  summarySheet.getRow(rowIdx).height = 24
  rowIdx++

  const kpis: Array<{ label: string; value: number; format: string; note: string }> = [
    { label: 'Total de Clientes Exportados', value: summary.totalClients, format: INT_FORMAT, note: 'Registros incluídos na aba Base de Clientes' },
    { label: 'Clientes VIP', value: summary.vipCount, format: INT_FORMAT, note: 'Clientes marcados com fidelidade VIP' },
    { label: 'Clientes Ativos', value: summary.activeCount, format: INT_FORMAT, note: 'Status operacional ativo' },
    { label: 'Clientes Inativos / Bloqueados', value: summary.inactiveCount + summary.blockedCount, format: INT_FORMAT, note: `${summary.inactiveCount} inativo(s) e ${summary.blockedCount} bloqueado(s)` },
    { label: 'Clientes em Risco de Retenção (> 90 dias)', value: summary.churnRiskCount, format: INT_FORMAT, note: 'Elegíveis para campanha de reativação' },
    { label: 'Taxa de Retenção (90 dias)', value: summary.retentionRate / 100, format: '0%', note: `${summary.activeReturning} fidelizados recorrentes` },
    { label: 'Visitas Acumuladas', value: summary.totalVisits, format: INT_FORMAT, note: 'Somatório histórico de visitas registradas' },
    { label: 'Receita Total Gerada (R$)', value: summary.totalRevenue, format: BRL_FORMAT, note: 'Somatório financeiro atribuído aos clientes' },
    { label: 'Ticket Médio por Visita (R$)', value: summary.averageTicket, format: BRL_FORMAT, note: 'Receita total dividida por visitas' },
  ]

  for (const kpi of kpis) {
    const r = summarySheet.getRow(rowIdx)
    summarySheet.mergeCells(`C${rowIdx}:D${rowIdx}`)
    r.getCell(1).value = kpi.label
    r.getCell(2).value = kpi.value
    r.getCell(3).value = kpi.note
    r.height = 20
    r.getCell(1).font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FF1E293B' } }
    r.getCell(2).font = { name: 'Calibri', size: 11, bold: true, color: { argb: 'FF0F172A' } }
    r.getCell(2).numFmt = kpi.format
    r.getCell(2).alignment = { horizontal: 'right', vertical: 'middle' }
    r.getCell(3).font = { name: 'Calibri', size: 9, italic: true, color: { argb: 'FF64748B' } }
    r.getCell(3).alignment = { vertical: 'middle' }
    const bg = rowIdx % 2 === 0 ? 'FFFFFFFF' : 'FFF8FAFC'
    for (let col = 1; col <= 4; col++) {
      r.getCell(col).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: bg } }
      r.getCell(col).border = {
        top: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        right: { style: 'thin', color: { argb: 'FFE2E8F0' } },
      }
    }
    rowIdx++
  }

  if (summary.topCities.length > 0) {
    rowIdx += 1
    summarySheet.mergeCells(`A${rowIdx}:D${rowIdx}`)
    const cityHead = summarySheet.getCell(`A${rowIdx}`)
    cityHead.value = 'PRINCIPAIS LOCALIZAÇÕES (TOP 5 CIDADES)'
    cityHead.font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FFFFFFFF' } }
    cityHead.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E293B' } }
    cityHead.alignment = { vertical: 'middle', indent: 1 }
    summarySheet.getRow(rowIdx).height = 22
    rowIdx++

    for (const city of summary.topCities) {
      const r = summarySheet.getRow(rowIdx)
      r.getCell(1).value = sanitizeSpreadsheetCell(city.label)
      r.getCell(2).value = city.count
      r.getCell(2).numFmt = INT_FORMAT
      r.getCell(2).alignment = { horizontal: 'right', vertical: 'middle' }
      summarySheet.mergeCells(`C${rowIdx}:D${rowIdx}`)
      r.getCell(3).value =
        summary.totalClients > 0
          ? `${Math.round((city.count / summary.totalClients) * 100)}% da base exportada`
          : '0%'
      r.height = 19
      for (let col = 1; col <= 4; col++) {
        r.getCell(col).border = {
          top: { style: 'thin', color: { argb: 'FFE2E8F0' } },
          bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
          left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
          right: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        }
      }
      rowIdx++
    }
  }

  // =========================================================================
  // ABA 2: BASE DE CLIENTES
  // =========================================================================
  const dataSheet = workbook.addWorksheet('Base de Clientes', {
    properties: { tabColor: { argb: 'FF0F172A' } },
    views: [{ state: 'frozen', ySplit: 4, showGridLines: true }],
    pageSetup: { paperSize: 9, orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
  })

  dataSheet.columns = [
    { key: 'code', width: 14 },
    { key: 'name', width: 28 },
    { key: 'phone', width: 18 },
    { key: 'email', width: 28 },
    { key: 'cpf', width: 17 },
    { key: 'birth_date', width: 14 },
    { key: 'gender', width: 15 },
    { key: 'status', width: 12 },
    { key: 'vip', width: 12 },
    { key: 'city_state', width: 22 },
    { key: 'cep', width: 12 },
    { key: 'visits', width: 11 },
    { key: 'spent', width: 18 },
    { key: 'last_visit', width: 14 },
    { key: 'created_at', width: 14 },
    { key: 'notes', width: 34 },
  ]

  dataSheet.mergeCells('A1:P1')
  const dsTitle = dataSheet.getCell('A1')
  dsTitle.value = `BASE DE CLIENTES — ${sanitizeSpreadsheetCell(salon.name).toUpperCase()} (PODEROSA AGENDA)`
  dsTitle.font = { name: 'Calibri', size: 13, bold: true, color: { argb: 'FFFFFFFF' } }
  dsTitle.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } }
  dsTitle.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 }
  dataSheet.getRow(1).height = 28

  dataSheet.mergeCells('A2:P2')
  const dsSub = dataSheet.getCell('A2')
  dsSub.value = `Gerado em ${generatedLabel} | Escopo: ${sanitizeSpreadsheetCell(scopeLabel)} | Total: ${clients.length} registro(s) | LGPD: ${lgpdLabel}`
  dsSub.font = { name: 'Calibri', size: 9.5, italic: true, color: { argb: 'FF475569' } }
  dsSub.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF8FAFC' } }
  dsSub.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 }
  dataSheet.getRow(2).height = 19

  dataSheet.getRow(3).height = 6

  const headers = [
    'Código',
    'Nome Completo',
    'Telefone / WhatsApp',
    'E-mail',
    'CPF',
    'Nascimento',
    'Gênero',
    'Status',
    'Fidelidade',
    'Cidade / UF',
    'CEP',
    'Visitas',
    'Receita Gerada (R$)',
    'Última Visita',
    'Cadastro',
    'Observações',
  ]

  const headerRow = dataSheet.getRow(4)
  headerRow.values = headers
  headerRow.height = 26
  headerRow.eachCell((cell, colNumber) => {
    cell.font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FFFFFFFF' } }
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDC2626' } }
    cell.alignment = {
      vertical: 'middle',
      horizontal:
        colNumber === 1 || colNumber === 5 || colNumber === 6 || colNumber === 8 || colNumber === 9 || colNumber === 11 || colNumber === 14 || colNumber === 15
          ? 'center'
          : colNumber === 12 || colNumber === 13
          ? 'right'
          : 'left',
      wrapText: true,
    }
    cell.border = {
      top: { style: 'thin', color: { argb: 'FF991B1B' } },
      bottom: { style: 'medium', color: { argb: 'FF7F1D1D' } },
      left: { style: 'thin', color: { argb: 'FFB91C1C' } },
      right: { style: 'thin', color: { argb: 'FFB91C1C' } },
    }
  })

  dataSheet.autoFilter = 'A4:P4'

  const firstDataRow = 5
  clients.forEach((client, index) => {
    const rowNumber = firstDataRow + index
    const row = dataSheet.getRow(rowNumber)

    const statusLabel = formatClientStatusLabel(client.status)
    const vipLabel = client.is_vip ? 'VIP' : 'Padrão'

    row.values = [
      sanitizeSpreadsheetCell(client.code),
      sanitizeSpreadsheetCell(client.name),
      sanitizeSpreadsheetCell(formatClientPhoneDisplay(client.phone)),
      sanitizeSpreadsheetCell(client.email),
      sanitizeSpreadsheetCell(formatClientDocument(client.cpf, metadata.maskSensitiveData)),
      formatLocalDateBR(client.birth_date),
      formatGenderLabel(client.gender),
      statusLabel,
      vipLabel,
      sanitizeSpreadsheetCell(formatClientCityState(client)),
      formatCEP(client.address_zipcode),
      client.total_visits,
      client.total_spent,
      formatLocalDateBR(client.last_visit_at),
      formatLocalDateBR(client.created_at),
      sanitizeSpreadsheetCell(client.notes),
    ]

    row.height = 20
    const zebraBg = index % 2 === 0 ? 'FFFFFFFF' : 'FFF8FAFC'

    row.eachCell((cell, colNumber) => {
      cell.font = { name: 'Calibri', size: 10, color: { argb: 'FF1E293B' } }
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: zebraBg } }
      cell.border = {
        top: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        right: { style: 'thin', color: { argb: 'FFE2E8F0' } },
      }
      cell.alignment = {
        vertical: 'middle',
        horizontal:
          colNumber === 1 || colNumber === 5 || colNumber === 6 || colNumber === 8 || colNumber === 9 || colNumber === 11 || colNumber === 14 || colNumber === 15
            ? 'center'
            : colNumber === 12 || colNumber === 13
            ? 'right'
            : 'left',
      }
    })

    row.getCell(2).font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FF0F172A' } }

    row.getCell(12).numFmt = INT_FORMAT
    row.getCell(12).font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FF1D4ED8' } }

    row.getCell(13).numFmt = BRL_FORMAT
    row.getCell(13).font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FF047857' } }

    if (client.is_vip) {
      row.getCell(9).font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FFB45309' } }
      row.getCell(9).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEF3C7' } }
    }

    if (client.status === 'blocked') {
      row.getCell(8).font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FF991B1B' } }
      row.getCell(8).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEE2E2' } }
    } else if (client.status === 'inactive') {
      row.getCell(8).font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FF475569' } }
      row.getCell(8).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF1F5F9' } }
    } else {
      row.getCell(8).font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FF065F46' } }
      row.getCell(8).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD1FAE5' } }
    }
  })

  if (clients.length > 0) {
    const lastDataRow = firstDataRow + clients.length - 1
    const totalRowNumber = lastDataRow + 1
    const totalRow = dataSheet.getRow(totalRowNumber)
    totalRow.height = 24
    totalRow.getCell(1).value = 'TOTAIS'
    totalRow.getCell(2).value = `${clients.length} cliente(s)`
    totalRow.getCell(12).value = {
      formula: `SUBTOTAL(9,L${firstDataRow}:L${lastDataRow})`,
      result: summary.totalVisits,
    }
    totalRow.getCell(12).numFmt = INT_FORMAT
    totalRow.getCell(13).value = {
      formula: `SUBTOTAL(9,M${firstDataRow}:M${lastDataRow})`,
      result: summary.totalRevenue,
    }
    totalRow.getCell(13).numFmt = BRL_FORMAT

    for (let col = 1; col <= 16; col++) {
      const cell = totalRow.getCell(col)
      cell.font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FFFFFFFF' } }
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } }
      cell.alignment = {
        vertical: 'middle',
        horizontal: col === 12 || col === 13 ? 'right' : col === 1 ? 'center' : 'left',
      }
      cell.border = {
        top: { style: 'medium', color: { argb: 'FFDC2626' } },
        bottom: { style: 'medium', color: { argb: 'FF0F172A' } },
      }
    }
  }

  const output = await workbook.xlsx.writeBuffer()
  return Buffer.isBuffer(output) ? output : Buffer.from(output)
}
