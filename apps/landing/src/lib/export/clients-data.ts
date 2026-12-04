import {
  formatCNPJ,
  formatCPF,
  formatCurrency,
  formatDateTimeBRT,
  formatLocalDateBR,
  formatPhone,
  maskCPF,
} from '../formatters'

export const EXPORT_ALLOWED_ROLES = ['superadmin', 'owner', 'admin', 'manager'] as const

export type ExportClientsFormat = 'xlsx' | 'pdf'
export type ExportClientsScope = 'all' | 'filtered' | 'vip' | 'churn_risk'

export interface ExportClientRecord {
  id: string
  code: string
  salon_id: string
  name: string
  email: string | null
  phone: string | null
  cpf: string | null
  birth_date: string | null
  gender: string | null
  status: 'active' | 'inactive' | 'blocked'
  is_vip: boolean
  total_visits: number
  total_spent: number
  last_visit_at: string | null
  created_at: string
  address_city: string | null
  address_state: string | null
  address_neighborhood: string | null
  address_zipcode: string | null
  notes: string | null
}

export interface SalonExportContext {
  id: string
  name: string
  cnpj: string | null
  phone: string | null
  city: string | null
  state: string | null
  logoUrl: string | null
}

export interface ExportMetadata {
  generatedAt: Date
  generatedByName: string
  generatedByEmail: string
  generatedByRole: string
  scope: ExportClientsScope
  searchTerm?: string
  maskSensitiveData: boolean
}

export interface ClientExportSummary {
  totalClients: number
  vipCount: number
  activeCount: number
  inactiveCount: number
  blockedCount: number
  retentionRate: number
  activeReturning: number
  churnRiskCount: number
  totalVisits: number
  totalRevenue: number
  averageTicket: number
  topCities: Array<{ label: string; count: number }>
}

const FORMULA_INJECTION_REGEX = /^[\s\t\r]*[=+\-@\t\r]/
const CONTROL_CHARS_REGEX = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g
const MULTILINE_WHITESPACE_REGEX = /[\r\n]+/g

export function canExportClientsRole(role: string | null | undefined): boolean {
  if (!role) return false
  return (EXPORT_ALLOWED_ROLES as readonly string[]).includes(role)
}

/**
 * Neutraliza Formula / CSV Injection (OWASP) e caracteres de controle em células de texto.
 */
export function sanitizeSpreadsheetCell(value: string | null | undefined, fallback = '-'): string {
  if (value === null || value === undefined) return fallback
  const cleaned = String(value)
    .replace(CONTROL_CHARS_REGEX, '')
    .replace(MULTILINE_WHITESPACE_REGEX, ' ')
    .trim()

  if (!cleaned) return fallback

  if (FORMULA_INJECTION_REGEX.test(cleaned)) {
    return `'${cleaned}`
  }

  return cleaned
}

export function sanitizePlainText(value: string | null | undefined, fallback = '-'): string {
  if (value === null || value === undefined) return fallback
  const cleaned = String(value)
    .replace(CONTROL_CHARS_REGEX, '')
    .replace(MULTILINE_WHITESPACE_REGEX, ' ')
    .trim()
  return cleaned || fallback
}

export function formatClientCode(id: string | null | undefined): string {
  if (!id) return '-'
  const compact = id.replace(/-/g, '').slice(-8).toUpperCase()
  return compact ? `CLI-${compact}` : '-'
}

export function formatCEP(value: string | null | undefined): string {
  if (!value) return '-'
  const digits = value.replace(/\D/g, '').slice(0, 8)
  if (!digits) return '-'
  if (digits.length <= 5) return digits
  return `${digits.slice(0, 5)}-${digits.slice(5)}`
}

export function formatGenderLabel(gender: string | null | undefined): string {
  if (gender === 'F') return 'Feminino'
  if (gender === 'M') return 'Masculino'
  if (gender === 'O') return 'Outro'
  return 'Não informado'
}

export function formatClientStatusLabel(status: string | null | undefined): string {
  if (status === 'active') return 'Ativo'
  if (status === 'inactive') return 'Inativo'
  if (status === 'blocked') return 'Bloqueado'
  return 'Ativo'
}

export function formatScopeLabel(scope: ExportClientsScope, searchTerm?: string): string {
  if (scope === 'vip') return 'Somente Clientes VIP'
  if (scope === 'churn_risk') return 'Em risco de retenção (> 90 dias)'
  if (scope === 'filtered') {
    const clean = sanitizePlainText(searchTerm, '')
    return clean ? `Busca filtrada: "${clean}"` : 'Lista filtrada'
  }
  return 'Base completa do salão'
}

export function formatClientDocument(
  cpf: string | null | undefined,
  maskSensitiveData: boolean
): string {
  if (!cpf) return '-'
  const formatted = maskSensitiveData ? maskCPF(cpf) : formatCPF(cpf)
  return formatted || '-'
}

export function formatClientPhoneDisplay(phone: string | null | undefined): string {
  if (!phone) return '-'
  return formatPhone(phone) || '-'
}

export function formatClientCityState(record: Pick<ExportClientRecord, 'address_city' | 'address_state'>): string {
  const city = sanitizePlainText(record.address_city, '')
  const state = sanitizePlainText(record.address_state, '').toUpperCase()
  if (city && state) return `${city} - ${state}`
  return city || state || '-'
}

export function formatSalonDocument(cnpj: string | null | undefined): string {
  if (!cnpj) return 'Não informado'
  const formatted = formatCNPJ(cnpj)
  return formatted || 'Não informado'
}

export function normalizeClientRecord(row: Record<string, unknown>): ExportClientRecord {
  const id = typeof row.id === 'string' ? row.id : ''
  const rawStatus = typeof row.status === 'string' ? row.status : 'active'
  const status: ExportClientRecord['status'] =
    rawStatus === 'inactive' || rawStatus === 'blocked' ? rawStatus : 'active'

  const rawVisits = Number(row.total_visits ?? 0)
  const rawSpent = Number(row.total_spent ?? 0)

  const addressZip =
    typeof row.address_zipcode === 'string'
      ? row.address_zipcode
      : typeof row.address_zip === 'string'
      ? row.address_zip
      : typeof row.zip_code === 'string'
      ? row.zip_code
      : null

  const addressCity =
    typeof row.address_city === 'string'
      ? row.address_city
      : typeof row.city === 'string'
      ? row.city
      : null

  const addressState =
    typeof row.address_state === 'string'
      ? row.address_state
      : typeof row.state === 'string'
      ? row.state
      : null

  return {
    id,
    code: formatClientCode(id),
    salon_id: typeof row.salon_id === 'string' ? row.salon_id : '',
    name: typeof row.name === 'string' && row.name.trim() ? row.name.trim() : 'Cliente sem nome',
    email: typeof row.email === 'string' && row.email.trim() ? row.email.trim() : null,
    phone: typeof row.phone === 'string' && row.phone.trim() ? row.phone.trim() : null,
    cpf: typeof row.cpf === 'string' && row.cpf.trim() ? row.cpf.trim() : null,
    birth_date: typeof row.birth_date === 'string' && row.birth_date.trim() ? row.birth_date.trim() : null,
    gender: typeof row.gender === 'string' && row.gender.trim() ? row.gender.trim() : null,
    status,
    is_vip: Boolean(row.is_vip),
    total_visits: Number.isFinite(rawVisits) && rawVisits >= 0 ? Math.trunc(rawVisits) : 0,
    total_spent: Number.isFinite(rawSpent) && rawSpent >= 0 ? Number(rawSpent.toFixed(2)) : 0,
    last_visit_at:
      typeof row.last_visit_at === 'string' && row.last_visit_at.trim() ? row.last_visit_at.trim() : null,
    created_at:
      typeof row.created_at === 'string' && row.created_at.trim()
        ? row.created_at.trim()
        : new Date().toISOString(),
    address_city: addressCity,
    address_state: addressState,
    address_neighborhood:
      typeof row.address_neighborhood === 'string' && row.address_neighborhood.trim()
        ? row.address_neighborhood.trim()
        : null,
    address_zipcode: addressZip,
    notes: typeof row.notes === 'string' && row.notes.trim() ? row.notes.trim() : null,
  }
}

export function isClientChurnRisk(client: ExportClientRecord, referenceDate: Date = new Date()): boolean {
  if (client.total_visits <= 0) return false
  const ref = client.last_visit_at || client.created_at
  const parsed = new Date(ref)
  if (Number.isNaN(parsed.getTime())) return false
  const daysSince = (referenceDate.getTime() - parsed.getTime()) / (1000 * 3600 * 24)
  return daysSince > 90
}

export function filterClientsForExport(
  clients: ExportClientRecord[],
  scope: ExportClientsScope,
  searchTerm?: string,
  referenceDate: Date = new Date()
): ExportClientRecord[] {
  if (scope === 'vip') {
    return clients.filter((c) => c.is_vip)
  }

  if (scope === 'churn_risk') {
    return clients.filter((c) => isClientChurnRisk(c, referenceDate))
  }

  if (scope === 'filtered') {
    const query = (searchTerm || '').trim().toLowerCase()
    if (!query) return clients
    const digitsQuery = query.replace(/\D/g, '')

    return clients.filter((c) => {
      const nameMatch = c.name.toLowerCase().includes(query)
      const emailMatch = c.email?.toLowerCase().includes(query) ?? false
      const cityMatch = c.address_city?.toLowerCase().includes(query) ?? false
      const phoneMatch =
        (c.phone?.toLowerCase().includes(query) ?? false) ||
        (digitsQuery.length >= 3 && (c.phone?.replace(/\D/g, '').includes(digitsQuery) ?? false))
      const cpfMatch =
        digitsQuery.length >= 3 && (c.cpf?.replace(/\D/g, '').includes(digitsQuery) ?? false)

      return nameMatch || emailMatch || cityMatch || phoneMatch || cpfMatch
    })
  }

  return clients
}

export function computeClientExportSummary(
  clients: ExportClientRecord[],
  referenceDate: Date = new Date()
): ClientExportSummary {
  let vipCount = 0
  let activeCount = 0
  let inactiveCount = 0
  let blockedCount = 0
  let activeReturning = 0
  let churnRiskCount = 0
  let totalVisits = 0
  let totalRevenue = 0
  const cityCounts = new Map<string, number>()

  for (const client of clients) {
    if (client.is_vip) vipCount++
    if (client.status === 'active') activeCount++
    else if (client.status === 'inactive') inactiveCount++
    else if (client.status === 'blocked') blockedCount++

    totalVisits += client.total_visits
    totalRevenue += client.total_spent

    if (client.total_visits > 0) {
      if (isClientChurnRisk(client, referenceDate)) {
        churnRiskCount++
      } else if (client.total_visits > 1) {
        activeReturning++
      }
    }

    const cityLabel = formatClientCityState(client)
    if (cityLabel !== '-') {
      cityCounts.set(cityLabel, (cityCounts.get(cityLabel) || 0) + 1)
    }
  }

  const eligible = activeReturning + churnRiskCount
  const retentionRate = eligible > 0 ? Math.round((activeReturning / eligible) * 100) : 0
  const roundedRevenue = Number(totalRevenue.toFixed(2))
  const averageTicket =
    totalVisits > 0
      ? Number((roundedRevenue / totalVisits).toFixed(2))
      : clients.length > 0
      ? Number((roundedRevenue / clients.length).toFixed(2))
      : 0

  const topCities = Array.from(cityCounts.entries())
    .map(([label, count]) => ({ label, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 5)

  return {
    totalClients: clients.length,
    vipCount,
    activeCount,
    inactiveCount,
    blockedCount,
    retentionRate,
    activeReturning,
    churnRiskCount,
    totalVisits,
    totalRevenue: roundedRevenue,
    averageTicket,
    topCities,
  }
}

export function buildExportFilename(
  salonName: string,
  format: ExportClientsFormat,
  scope: ExportClientsScope,
  now: Date = new Date()
): string {
  const slugSalon = (salonName || 'salao')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32) || 'salao'

  const brtParts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now)

  const scopeSlug =
    scope === 'vip'
      ? 'vip'
      : scope === 'churn_risk'
      ? 'risco-retencao'
      : scope === 'filtered'
      ? 'filtrado'
      : 'completo'

  return `clientes-${slugSalon}-${scopeSlug}-${brtParts}.${format}`
}

export { formatCurrency, formatDateTimeBRT, formatLocalDateBR }
