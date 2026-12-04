import 'server-only'

import PDFDocument from 'pdfkit'
import {
  computeClientExportSummary,
  formatClientCityState,
  formatClientDocument,
  formatClientPhoneDisplay,
  formatClientStatusLabel,
  formatCurrency,
  formatDateTimeBRT,
  formatGenderLabel,
  formatLocalDateBR,
  formatSalonDocument,
  formatScopeLabel,
  sanitizePlainText,
  type ExportClientRecord,
  type ExportMetadata,
  type SalonExportContext,
} from './clients-data'

const PAGE_WIDTH = 841.89 // A4 landscape width (pt)
const PAGE_HEIGHT = 595.28 // A4 landscape height (pt)
const MARGIN_X = 26
const CONTENT_WIDTH = PAGE_WIDTH - MARGIN_X * 2 // ~789.89 pt
const FOOTER_SAFE_Y = PAGE_HEIGHT - 40

const MAX_LOGO_BYTES = 2 * 1024 * 1024

interface TableCol {
  key: string
  label: string
  width: number
  align: 'left' | 'center' | 'right'
}

const TABLE_COLUMNS: TableCol[] = [
  { key: 'code', label: 'Código', width: 58, align: 'center' },
  { key: 'name', label: 'Cliente', width: 138, align: 'left' },
  { key: 'contact', label: 'Contato (Tel / E-mail)', width: 138, align: 'left' },
  { key: 'cpf', label: 'CPF', width: 76, align: 'center' },
  { key: 'birth', label: 'Nasc. / Gênero', width: 68, align: 'center' },
  { key: 'city', label: 'Cidade / UF', width: 88, align: 'left' },
  { key: 'status', label: 'Status / VIP', width: 64, align: 'center' },
  { key: 'visits', label: 'Visitas', width: 38, align: 'right' },
  { key: 'last_visit', label: 'Últ. Visita', width: 54, align: 'center' },
  { key: 'spent', label: 'Receita (R$)', width: 67.89, align: 'right' },
]

/**
 * Converte texto para caracteres compatíveis com fontes Type1 WinAnsi do PDFKit (acentuados PT-BR preservados).
 */
function toWinAnsiSafe(input: string): string {
  return input
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\u2026/g, '...')
    .replace(/[^\x20-\x7E\xA0-\xFF]/g, '')
    .trim()
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  return `${text.slice(0, Math.max(1, maxChars - 3))}...`
}

function hasValidImageMagicBytes(buf: Buffer): boolean {
  if (buf.length < 8) return false
  const isPng =
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
  const isJpeg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff
  return isPng || isJpeg
}

async function resolveSafeSalonLogoBuffer(logoUrl: string | null): Promise<Buffer | null> {
  if (!logoUrl) return null
  try {
    const parsed = new URL(logoUrl)
    if (parsed.protocol !== 'https:') return null

    const configuredSupabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
    let allowedHost: string | null = null
    if (configuredSupabaseUrl) {
      try {
        allowedHost = new URL(configuredSupabaseUrl).hostname.toLowerCase()
      } catch {
        allowedHost = null
      }
    }

    const host = parsed.hostname.toLowerCase()
    const isAllowedHost =
      (allowedHost && host === allowedHost) || host.endsWith('.supabase.co')
    if (!isAllowedHost) return null

    if (
      !parsed.pathname.includes('/storage/v1/object/public/salon_assets/') &&
      !parsed.pathname.includes('/storage/v1/object/public/salon-logos/')
    ) {
      return null
    }

    const response = await fetch(parsed.toString(), {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(3000),
    })

    if (!response.ok) return null
    const contentLength = Number(response.headers.get('content-length') || '0')
    if (contentLength > MAX_LOGO_BYTES) return null

    const arrayBuffer = await response.arrayBuffer()
    const buffer = Buffer.from(arrayBuffer)
    if (buffer.length === 0 || buffer.length > MAX_LOGO_BYTES) return null
    if (!hasValidImageMagicBytes(buffer)) return null

    return buffer
  } catch {
    return null
  }
}

function drawDocumentHeader(
  doc: PDFKit.PDFDocument,
  salon: SalonExportContext,
  metadata: ExportMetadata,
  logoBuffer: Buffer | null,
  isContinuation: boolean
): number {
  const headerHeight = isContinuation ? 48 : 74
  const y0 = 20

  // Fundo escuro + faixa crimson no topo
  doc.save()
  doc.roundedRect(MARGIN_X, y0, CONTENT_WIDTH, headerHeight, 6).fill('#0F172A')
  doc.rect(MARGIN_X, y0, CONTENT_WIDTH, 4).fill('#DC2626')

  const textStartX = isContinuation ? MARGIN_X + 14 : MARGIN_X + 64

  if (!isContinuation) {
    const badgeX = MARGIN_X + 14
    const badgeY = y0 + 15
    if (logoBuffer) {
      try {
        doc.save()
        doc.roundedRect(badgeX, badgeY, 42, 42, 6).clip()
        doc.image(logoBuffer, badgeX, badgeY, { fit: [42, 42], align: 'center', valign: 'center' })
        doc.restore()
      } catch {
        drawMonogramBadge(doc, badgeX, badgeY, salon.name)
      }
    } else {
      drawMonogramBadge(doc, badgeX, badgeY, salon.name)
    }
  }

  const safeSalonName = toWinAnsiSafe(sanitizePlainText(salon.name, 'Salão Parceiro')).toUpperCase()
  const scopeText = toWinAnsiSafe(formatScopeLabel(metadata.scope, metadata.searchTerm))
  const generatedLabel = toWinAnsiSafe(formatDateTimeBRT(metadata.generatedAt))
  const lgpdTag = metadata.maskSensitiveData ? 'LGPD: CPF Mascarado' : 'LGPD: Completo (Autorizado)'

  if (isContinuation) {
    doc
      .font('Helvetica-Bold')
      .fontSize(11)
      .fillColor('#FFFFFF')
      .text(truncateText(`${safeSalonName} - RELATÓRIO DE CLIENTES (CONTINUAÇÃO)`, 72), textStartX, y0 + 14, {
        lineBreak: false,
      })
    doc
      .font('Helvetica')
      .fontSize(8)
      .fillColor('#CBD5E1')
      .text(truncateText(`Escopo: ${scopeText}  |  Emissão: ${generatedLabel}`, 110), textStartX, y0 + 29, {
        lineBreak: false,
      })
    doc.restore()
    return y0 + headerHeight + 10
  }

  doc
    .font('Helvetica-Bold')
    .fontSize(7.5)
    .fillColor('#FCA5A5')
    .text('PODEROSA AGENDA CRM  •  RELATÓRIO GERENCIAL DE CLIENTES', textStartX, y0 + 13, {
      lineBreak: false,
    })

  doc
    .font('Helvetica-Bold')
    .fontSize(15)
    .fillColor('#FFFFFF')
    .text(truncateText(safeSalonName, 44), textStartX, y0 + 24, { lineBreak: false })

  const salonInfoParts = [
    `CNPJ: ${formatSalonDocument(salon.cnpj)}`,
    salon.city && salon.state
      ? `${toWinAnsiSafe(salon.city)}/${toWinAnsiSafe(salon.state.toUpperCase())}`
      : salon.city
      ? toWinAnsiSafe(salon.city)
      : null,
    salon.phone ? `Tel: ${formatClientPhoneDisplay(salon.phone)}` : null,
  ].filter(Boolean)

  doc
    .font('Helvetica')
    .fontSize(8)
    .fillColor('#CBD5E1')
    .text(truncateText(salonInfoParts.join('  |  '), 85), textStartX, y0 + 44, { lineBreak: false })

  doc
    .font('Helvetica')
    .fontSize(7.5)
    .fillColor('#94A3B8')
    .text(truncateText(`Escopo: ${scopeText}`, 85), textStartX, y0 + 57, { lineBreak: false })

  // Metadados à direita
  const rightBoxX = MARGIN_X + CONTENT_WIDTH - 245
  doc
    .font('Helvetica-Bold')
    .fontSize(8)
    .fillColor('#FFFFFF')
    .text(`Emitido em: ${generatedLabel}`, rightBoxX, y0 + 16, {
      width: 230,
      align: 'right',
      lineBreak: false,
    })

  const issuer = toWinAnsiSafe(
    `${sanitizePlainText(metadata.generatedByName, 'Gestor')} (${metadata.generatedByRole})`
  )
  doc
    .font('Helvetica')
    .fontSize(7.5)
    .fillColor('#CBD5E1')
    .text(truncateText(`Responsável: ${issuer}`, 44), rightBoxX, y0 + 29, {
      width: 230,
      align: 'right',
      lineBreak: false,
    })

  // Pill LGPD
  const pillW = 148
  const pillX = MARGIN_X + CONTENT_WIDTH - pillW - 15
  const pillY = y0 + 44
  doc
    .roundedRect(pillX, pillY, pillW, 17, 4)
    .fill(metadata.maskSensitiveData ? '#065F46' : '#B45309')
  doc
    .font('Helvetica-Bold')
    .fontSize(7.5)
    .fillColor('#FFFFFF')
    .text(lgpdTag, pillX, pillY + 4.5, { width: pillW, align: 'center', lineBreak: false })

  doc.restore()
  return y0 + headerHeight + 10
}

function drawMonogramBadge(doc: PDFKit.PDFDocument, x: number, y: number, salonName: string) {
  const initial = toWinAnsiSafe(salonName || 'P').charAt(0).toUpperCase() || 'P'
  doc.save()
  doc.roundedRect(x, y, 42, 42, 7).fill('#DC2626')
  doc
    .font('Helvetica-Bold')
    .fontSize(20)
    .fillColor('#FFFFFF')
    .text(initial, x, y + 11, { width: 42, align: 'center', lineBreak: false })
  doc.restore()
}

function drawKpiCards(
  doc: PDFKit.PDFDocument,
  y: number,
  summary: ReturnType<typeof computeClientExportSummary>
): number {
  const cards = [
    {
      label: 'TOTAL EXPORTADO',
      value: `${summary.totalClients}`,
      sub: `${summary.activeCount} ativo(s)  |  ${summary.inactiveCount + summary.blockedCount} inat./bloq.`,
      accent: '#DC2626',
    },
    {
      label: 'CLIENTES VIP',
      value: `${summary.vipCount}`,
      sub:
        summary.totalClients > 0
          ? `${Math.round((summary.vipCount / summary.totalClients) * 100)}% da base exportada`
          : '0% da base',
      accent: '#D97706',
    },
    {
      label: 'RETENÇÃO (90 DIAS)',
      value: `${summary.retentionRate}%`,
      sub: `${summary.churnRiskCount} em risco (>90d sem visita)`,
      accent: '#2563EB',
    },
    {
      label: 'VISITAS ACUMULADAS',
      value: `${summary.totalVisits}`,
      sub: `${summary.activeReturning} cliente(s) recorrente(s)`,
      accent: '#0F172A',
    },
    {
      label: 'RECEITA ACUMULADA',
      value: toWinAnsiSafe(formatCurrency(summary.totalRevenue)),
      sub: `Ticket médio/visita: ${toWinAnsiSafe(formatCurrency(summary.averageTicket))}`,
      accent: '#059669',
    },
  ]

  const gap = 8
  const cardWidth = (CONTENT_WIDTH - gap * (cards.length - 1)) / cards.length
  const cardHeight = 46

  cards.forEach((card, idx) => {
    const x = MARGIN_X + idx * (cardWidth + gap)
    doc.save()
    doc.roundedRect(x, y, cardWidth, cardHeight, 5).fillAndStroke('#FFFFFF', '#E2E8F0')
    doc.rect(x, y, cardWidth, 3).fill(card.accent)

    doc
      .font('Helvetica-Bold')
      .fontSize(6.8)
      .fillColor('#64748B')
      .text(card.label, x + 8, y + 7, { width: cardWidth - 16, lineBreak: false })

    doc
      .font('Helvetica-Bold')
      .fontSize(12.5)
      .fillColor('#0F172A')
      .text(card.value, x + 8, y + 17, { width: cardWidth - 16, lineBreak: false })

    doc
      .font('Helvetica')
      .fontSize(6.8)
      .fillColor('#64748B')
      .text(truncateText(card.sub, 34), x + 8, y + 33, { width: cardWidth - 16, lineBreak: false })

    doc.restore()
  })

  return y + cardHeight + 10
}

function drawTableHeaderRow(doc: PDFKit.PDFDocument, y: number): number {
  const rowH = 22
  doc.save()
  doc.rect(MARGIN_X, y, CONTENT_WIDTH, rowH).fill('#0F172A')
  doc.rect(MARGIN_X, y + rowH - 2, CONTENT_WIDTH, 2).fill('#DC2626')

  let curX = MARGIN_X
  for (const col of TABLE_COLUMNS) {
    doc
      .font('Helvetica-Bold')
      .fontSize(7.2)
      .fillColor('#FFFFFF')
      .text(col.label.toUpperCase(), curX + 4, y + 7, {
        width: col.width - 8,
        align: col.align,
        lineBreak: false,
      })
    curX += col.width
  }
  doc.restore()
  return y + rowH
}

function drawClientRow(
  doc: PDFKit.PDFDocument,
  client: ExportClientRecord,
  y: number,
  rowIndex: number,
  maskSensitiveData: boolean
): number {
  const rowH = 27
  const bg = rowIndex % 2 === 0 ? '#FFFFFF' : '#F8FAFC'

  doc.save()
  doc.rect(MARGIN_X, y, CONTENT_WIDTH, rowH).fill(bg)
  doc
    .moveTo(MARGIN_X, y + rowH)
    .lineTo(MARGIN_X + CONTENT_WIDTH, y + rowH)
    .lineWidth(0.5)
    .strokeColor('#E2E8F0')
    .stroke()

  let curX = MARGIN_X
  const drawCellText = (
    text: string,
    width: number,
    align: 'left' | 'center' | 'right',
    options: { bold?: boolean; color?: string; size?: number; offsetY?: number } = {}
  ) => {
    doc
      .font(options.bold ? 'Helvetica-Bold' : 'Helvetica')
      .fontSize(options.size ?? 7.4)
      .fillColor(options.color ?? '#1E293B')
      .text(text, curX + 4, y + (options.offsetY ?? 9), {
        width: width - 8,
        align,
        lineBreak: false,
      })
  }

  // 1. Código
  drawCellText(client.code, TABLE_COLUMNS[0].width, 'center', {
    color: '#475569',
    size: 7,
    offsetY: 10,
  })
  curX += TABLE_COLUMNS[0].width

  // 2. Cliente (Nome + cidade/bairro ou VIP tag textual secundária)
  const safeName = truncateText(toWinAnsiSafe(client.name), 30)
  drawCellText(safeName, TABLE_COLUMNS[1].width, 'left', {
    bold: true,
    color: '#0F172A',
    size: 7.7,
    offsetY: 5,
  })
  const noteOrNeighborhood = client.address_neighborhood
    ? toWinAnsiSafe(client.address_neighborhood)
    : client.notes
    ? toWinAnsiSafe(client.notes)
    : ''
  if (noteOrNeighborhood) {
    drawCellText(truncateText(noteOrNeighborhood, 28), TABLE_COLUMNS[1].width, 'left', {
      color: '#64748B',
      size: 6.4,
      offsetY: 15,
    })
  }
  curX += TABLE_COLUMNS[1].width

  // 3. Contato (Tel / Email)
  const phoneDisplay = toWinAnsiSafe(formatClientPhoneDisplay(client.phone))
  const emailDisplay = client.email ? truncateText(toWinAnsiSafe(client.email), 30) : '-'
  drawCellText(phoneDisplay, TABLE_COLUMNS[2].width, 'left', {
    color: '#1E293B',
    size: 7.3,
    offsetY: 5,
  })
  drawCellText(emailDisplay, TABLE_COLUMNS[2].width, 'left', {
    color: '#64748B',
    size: 6.5,
    offsetY: 15,
  })
  curX += TABLE_COLUMNS[2].width

  // 4. CPF
  const cpfDisplay = toWinAnsiSafe(formatClientDocument(client.cpf, maskSensitiveData))
  drawCellText(cpfDisplay, TABLE_COLUMNS[3].width, 'center', {
    color: '#334155',
    size: 7.2,
    offsetY: 10,
  })
  curX += TABLE_COLUMNS[3].width

  // 5. Nasc / Gênero
  drawCellText(formatLocalDateBR(client.birth_date), TABLE_COLUMNS[4].width, 'center', {
    color: '#1E293B',
    size: 7.2,
    offsetY: 5,
  })
  drawCellText(toWinAnsiSafe(formatGenderLabel(client.gender)), TABLE_COLUMNS[4].width, 'center', {
    color: '#64748B',
    size: 6.4,
    offsetY: 15,
  })
  curX += TABLE_COLUMNS[4].width

  // 6. Cidade / UF + CEP
  const cityState = truncateText(toWinAnsiSafe(formatClientCityState(client)), 19)
  drawCellText(cityState, TABLE_COLUMNS[5].width, 'left', {
    color: '#1E293B',
    size: 7.2,
    offsetY: client.address_zipcode ? 5 : 10,
  })
  if (client.address_zipcode) {
    drawCellText(`CEP: ${toWinAnsiSafe(client.address_zipcode)}`, TABLE_COLUMNS[5].width, 'left', {
      color: '#64748B',
      size: 6.3,
      offsetY: 15,
    })
  }
  curX += TABLE_COLUMNS[5].width

  // 7. Status / VIP pills
  const statusLabel = formatClientStatusLabel(client.status)
  const pillColor =
    client.status === 'blocked'
      ? { bg: '#FEE2E2', fg: '#991B1B' }
      : client.status === 'inactive'
      ? { bg: '#E2E8F0', fg: '#475569' }
      : { bg: '#D1FAE5', fg: '#065F46' }

  const pillW = 52
  const pillX = curX + (TABLE_COLUMNS[6].width - pillW) / 2
  const pillY = client.is_vip ? y + 3 : y + 7
  doc.roundedRect(pillX, pillY, pillW, 12, 3).fill(pillColor.bg)
  doc
    .font('Helvetica-Bold')
    .fontSize(6.5)
    .fillColor(pillColor.fg)
    .text(statusLabel.toUpperCase(), pillX, pillY + 2.8, {
      width: pillW,
      align: 'center',
      lineBreak: false,
    })

  if (client.is_vip) {
    const vipY = y + 16
    doc.roundedRect(pillX + 10, vipY, pillW - 20, 9.5, 2.5).fill('#FEF3C7')
    doc
      .font('Helvetica-Bold')
      .fontSize(6)
      .fillColor('#B45309')
      .text('VIP', pillX + 10, vipY + 1.8, {
        width: pillW - 20,
        align: 'center',
        lineBreak: false,
      })
  }
  curX += TABLE_COLUMNS[6].width

  // 8. Visitas
  drawCellText(`${client.total_visits}`, TABLE_COLUMNS[7].width, 'right', {
    bold: true,
    color: '#1D4ED8',
    size: 7.6,
    offsetY: 10,
  })
  curX += TABLE_COLUMNS[7].width

  // 9. Última Visita
  drawCellText(formatLocalDateBR(client.last_visit_at), TABLE_COLUMNS[8].width, 'center', {
    color: '#475569',
    size: 7.1,
    offsetY: 10,
  })
  curX += TABLE_COLUMNS[8].width

  // 10. Receita (R$)
  drawCellText(toWinAnsiSafe(formatCurrency(client.total_spent)), TABLE_COLUMNS[9].width, 'right', {
    bold: true,
    color: '#047857',
    size: 7.4,
    offsetY: 10,
  })

  doc.restore()
  return y + rowH
}

function drawTotalsBar(
  doc: PDFKit.PDFDocument,
  y: number,
  summary: ReturnType<typeof computeClientExportSummary>
): number {
  const barH = 24
  doc.save()
  doc.rect(MARGIN_X, y, CONTENT_WIDTH, barH).fill('#0F172A')
  doc.rect(MARGIN_X, y, CONTENT_WIDTH, 2).fill('#DC2626')

  doc
    .font('Helvetica-Bold')
    .fontSize(8)
    .fillColor('#FFFFFF')
    .text(`CONSOLIDADO DA LISTAGEM: ${summary.totalClients} cliente(s)`, MARGIN_X + 8, y + 8, {
      width: 340,
      lineBreak: false,
    })

  const visitsX =
    MARGIN_X +
    TABLE_COLUMNS.slice(0, 7).reduce((sum, c) => sum + c.width, 0)
  doc
    .font('Helvetica-Bold')
    .fontSize(8)
    .fillColor('#93C5FD')
    .text(`${summary.totalVisits} visitas`, visitsX - 18, y + 8, {
      width: TABLE_COLUMNS[7].width + 18,
      align: 'right',
      lineBreak: false,
    })

  const spentX = MARGIN_X + CONTENT_WIDTH - TABLE_COLUMNS[9].width - 28
  doc
    .font('Helvetica-Bold')
    .fontSize(8.2)
    .fillColor('#6EE7B7')
    .text(toWinAnsiSafe(formatCurrency(summary.totalRevenue)), spentX, y + 8, {
      width: TABLE_COLUMNS[9].width + 22,
      align: 'right',
      lineBreak: false,
    })

  doc.restore()
  return y + barH
}

export async function generateClientsPdfBuffer(
  clients: ExportClientRecord[],
  salon: SalonExportContext,
  metadata: ExportMetadata
): Promise<Buffer> {
  const logoBuffer = await resolveSafeSalonLogoBuffer(salon.logoUrl)
  const summary = computeClientExportSummary(clients, metadata.generatedAt)

  return new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      layout: 'landscape',
      margins: { top: 20, bottom: 36, left: MARGIN_X, right: MARGIN_X },
      bufferPages: true,
      info: {
        Title: `Relatório de Clientes - ${toWinAnsiSafe(salon.name)}`,
        Author: toWinAnsiSafe(metadata.generatedByName),
        Subject: 'Relatório Gerencial de Clientes CRM - Poderosa Agenda',
        Creator: 'Poderosa Agenda Enterprise',
      },
    })

    const chunks: Buffer[] = []
    doc.on('data', (chunk: Buffer) => chunks.push(chunk))
    doc.on('error', reject)
    doc.on('end', () => resolve(Buffer.concat(chunks)))

    let cursorY = drawDocumentHeader(doc, salon, metadata, logoBuffer, false)
    cursorY = drawKpiCards(doc, cursorY, summary)
    cursorY = drawTableHeaderRow(doc, cursorY)

    clients.forEach((client, index) => {
      if (cursorY + 27 > FOOTER_SAFE_Y) {
        doc.addPage()
        cursorY = drawDocumentHeader(doc, salon, metadata, logoBuffer, true)
        cursorY = drawTableHeaderRow(doc, cursorY)
      }
      cursorY = drawClientRow(doc, client, cursorY, index, metadata.maskSensitiveData)
    })

    if (cursorY + 26 > FOOTER_SAFE_Y) {
      doc.addPage()
      cursorY = drawDocumentHeader(doc, salon, metadata, logoBuffer, true)
    }
    drawTotalsBar(doc, cursorY + 2, summary)

    // Rodapé global em todas as páginas
    const pageRange = doc.bufferedPageRange()
    const footerY = PAGE_HEIGHT - 24
    const safeSalonFooter = truncateText(
      toWinAnsiSafe(`${sanitizePlainText(salon.name, 'Salão')} • Poderosa Agenda CRM`),
      48
    )

    for (let i = 0; i < pageRange.count; i++) {
      doc.switchToPage(pageRange.start + i)
      // Zera temporariamente a margem inferior para evitar auto-paginação do PDFKit ao escrever o rodapé
      const prevBottomMargin = doc.page.margins.bottom
      doc.page.margins.bottom = 0
      doc.save()
      doc
        .moveTo(MARGIN_X, footerY - 6)
        .lineTo(MARGIN_X + CONTENT_WIDTH, footerY - 6)
        .lineWidth(0.5)
        .strokeColor('#CBD5E1')
        .stroke()

      doc
        .font('Helvetica')
        .fontSize(7.2)
        .fillColor('#64748B')
        .text(safeSalonFooter, MARGIN_X, footerY, {
          width: 250,
          height: 12,
          align: 'left',
          lineBreak: false,
        })

      doc
        .font('Helvetica')
        .fontSize(7.2)
        .fillColor('#64748B')
        .text('Documento confidencial  •  LGPD (Lei 13.709/2018)', MARGIN_X + 245, footerY, {
          width: 300,
          height: 12,
          align: 'center',
          lineBreak: false,
        })

      doc
        .font('Helvetica-Bold')
        .fontSize(7.5)
        .fillColor('#334155')
        .text(`Página ${i + 1} de ${pageRange.count}`, MARGIN_X + CONTENT_WIDTH - 140, footerY, {
          width: 140,
          height: 12,
          align: 'right',
          lineBreak: false,
        })
      doc.restore()
      doc.page.margins.bottom = prevBottomMargin
    }

    doc.end()
  })
}
