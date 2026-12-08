import { randomUUID } from 'node:crypto'
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { AuthorizationError } from '@/lib/auth/authorization'
import { getTrustedTenantContext, type TenantContext } from '@/lib/auth/tenant'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { checkRateLimit, createRateLimitHeaders, getClientIP, RATE_LIMIT_PRESETS } from '@/lib/rate-limit'
import { log } from '@/lib/observability/logger'
import {
  buildExportFilename,
  canExportClientsRole,
  filterClientsForExport,
  normalizeClientRecord,
  type ExportClientRecord,
  type SalonExportContext,
} from '@/lib/export/clients-data'
import { generateClientsExcelBuffer } from '@/lib/export/clients-excel'
import { generateClientsPdfBuffer } from '@/lib/export/clients-pdf'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const BATCH_SIZE = 1000
const MAX_XLSX_ROWS = 15_000
const MAX_PDF_ROWS = 5_000

const CLIENT_EXPORT_RATE_LIMIT = {
  ...RATE_LIMIT_PRESETS.EXPORT,
  limit: 20,
  windowSizeSeconds: 3600,
  identifier: 'clients-export',
  errorMessage: 'Limite temporário de exportações atingido. Aguarde alguns minutos.',
}

const exportRequestSchema = z.object({
  format: z.enum(['xlsx', 'pdf']),
  scope: z.enum(['all', 'filtered', 'vip', 'churn_risk']).default('all'),
  search: z.string().trim().max(120).optional().default(''),
  maskSensitiveData: z.boolean().optional().default(true),
})

async function writeExportAuditLog(params: {
  requestId: string
  userId: string | null
  salonId: string | null
  status: 'SUCCESS' | 'FAILED' | 'UNAUTHORIZED' | 'FORBIDDEN' | 'ERROR'
  errorCode?: string
  metadata?: Record<string, unknown>
  durationMs: number
  ipAddress: string
  userAgent: string | null
}) {
  try {
    const admin = createAdminClient()
    await admin.from('audit_logs').insert({
      request_id: params.requestId,
      operation: 'EXPORT_CLIENTS',
      user_id: params.userId,
      salon_id: params.salonId,
      target_table: 'clients',
      status: params.status,
      error_code: params.errorCode ?? null,
      metadata: (params.metadata ?? {}) as Record<string, string | number | boolean | null>,
      duration_ms: params.durationMs,
      ip_address: params.ipAddress,
      user_agent: params.userAgent ? params.userAgent.slice(0, 250) : null,
    })
  } catch (err) {
    log.warn('[EXPORT] Failed to write audit_logs entry', {
      requestId: params.requestId,
      error: err instanceof Error ? err.message : 'Unknown error',
    })
  }
}

export async function POST(request: NextRequest) {
  const startTime = Date.now()
  const requestId = randomUUID()
  const ip = getClientIP(request)
  const userAgent = request.headers.get('user-agent')

  let tenant: TenantContext | null = null

  try {
    tenant = await getTrustedTenantContext()
  } catch (err) {
    if (err instanceof AuthorizationError) {
      log.securityEvent('Unauthorized access attempt to clients export', 'medium', {
        requestId,
        ip,
        code: err.code,
      })
      return NextResponse.json(
        { error: err.statusCode === 401 ? 'Sessão expirada. Faça login novamente.' : 'Acesso negado ao salão.' },
        { status: err.statusCode }
      )
    }
    return NextResponse.json({ error: 'Erro ao validar sessão' }, { status: 500 })
  }

  if (!tenant.salonId) {
    return NextResponse.json({ error: 'Salão não identificado para este usuário.' }, { status: 400 })
  }

  const body = await request.json().catch(() => null)
  const parsed = exportRequestSchema.safeParse(body)

  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message || 'Parâmetros de exportação inválidos.' },
      { status: 400 }
    )
  }

  const { format, scope, search, maskSensitiveData } = parsed.data

  // RBAC estrito: somente papéis gerenciais podem exportar dados cadastrais e financeiros
  if (!canExportClientsRole(tenant.userRole)) {
    log.securityEvent('Role forbidden from exporting clients', 'medium', {
      requestId,
      userId: tenant.userId,
      salonId: tenant.salonId,
      role: tenant.userRole,
      ip,
    })

    await writeExportAuditLog({
      requestId,
      userId: tenant.userId,
      salonId: tenant.salonId,
      status: 'FORBIDDEN',
      errorCode: 'ROLE_FORBIDDEN',
      metadata: {
        role: tenant.userRole,
        format,
        scope,
      },
      durationMs: Date.now() - startTime,
      ipAddress: ip,
      userAgent,
    })

    return NextResponse.json(
      { error: 'Permissão insuficiente. Apenas proprietário, administrador ou gerente podem exportar clientes.' },
      { status: 403 }
    )
  }

  // Rate limit por usuário/tenant
  const rateLimitResult = checkRateLimit(CLIENT_EXPORT_RATE_LIMIT, {
    ip,
    userId: tenant.userId,
    tenantId: tenant.salonId,
  })

  if (!rateLimitResult.success) {
    const headers = createRateLimitHeaders(rateLimitResult)
    headers.set('X-Request-Id', requestId)
    return NextResponse.json(
      { error: CLIENT_EXPORT_RATE_LIMIT.errorMessage },
      { status: 429, headers }
    )
  }

  try {
    const supabase = await createClient()

    // Buscar dados cadastrais do salão e logo (RLS-protected)
    const [{ data: salonRow }, { data: settingsRow }] = await Promise.all([
      supabase
        .from('salons')
        .select('id, name, cnpj, phone, city, state')
        .eq('id', tenant.salonId)
        .maybeSingle(),
      supabase
        .from('salon_settings')
        .select('logo_url')
        .eq('salon_id', tenant.salonId)
        .maybeSingle(),
    ])

    const salonContext: SalonExportContext = {
      id: tenant.salonId,
      name: salonRow?.name || tenant.salonName || 'Salão',
      cnpj: salonRow?.cnpj ?? null,
      phone: salonRow?.phone ?? null,
      city: salonRow?.city ?? null,
      state: salonRow?.state ?? null,
      logoUrl: settingsRow?.logo_url ?? null,
    }

    // Busca paginada do tenant (supera limite padrão de 1.000 linhas do PostgREST)
    const maxAllowedRows = format === 'pdf' ? MAX_PDF_ROWS : MAX_XLSX_ROWS
    const allNormalized: ExportClientRecord[] = []
    let offset = 0

    while (allNormalized.length < MAX_XLSX_ROWS) {
      let query = supabase
        .from('clients')
        .select('*')
        .eq('salon_id', tenant.salonId)
        .order('name', { ascending: true })
        .order('id', { ascending: true })
        .range(offset, offset + BATCH_SIZE - 1)

      if (scope === 'vip') {
        query = query.eq('is_vip', true)
      }

      const { data: batch, error: clientsError } = await query

      if (clientsError) {
        throw clientsError
      }

      if (!batch || batch.length === 0) {
        break
      }

      for (const row of batch) {
        allNormalized.push(normalizeClientRecord(row as unknown as Record<string, unknown>))
      }

      if (batch.length < BATCH_SIZE) {
        break
      }

      offset += BATCH_SIZE
    }

    const generatedAt = new Date()
    const filteredClients = filterClientsForExport(allNormalized, scope, search, generatedAt)

    if (filteredClients.length === 0) {
      return NextResponse.json(
        { error: 'Nenhum cliente encontrado para os filtros selecionados.' },
        { status: 422 }
      )
    }

    if (filteredClients.length > maxAllowedRows) {
      return NextResponse.json(
        {
          error: `A exportação em ${format.toUpperCase()} suporta até ${maxAllowedRows.toLocaleString('pt-BR')} registros por arquivo. Aplique um filtro para segmentar a base.`,
        },
        { status: 422 }
      )
    }

    const exportMetadata = {
      generatedAt,
      generatedByName: tenant.userName,
      generatedByEmail: tenant.userEmail,
      generatedByRole: tenant.userRole,
      scope,
      searchTerm: search,
      maskSensitiveData,
    }

    const buffer =
      format === 'xlsx'
        ? await generateClientsExcelBuffer(filteredClients, salonContext, exportMetadata)
        : await generateClientsPdfBuffer(filteredClients, salonContext, exportMetadata)

    const filename = buildExportFilename(salonContext.name, format, scope, generatedAt)

    await writeExportAuditLog({
      requestId,
      userId: tenant.userId,
      salonId: tenant.salonId,
      status: 'SUCCESS',
      metadata: {
        format,
        scope,
        total_records: filteredClients.length,
        masked_cpf: maskSensitiveData,
        search_applied: Boolean(search),
        role: tenant.userRole,
      },
      durationMs: Date.now() - startTime,
      ipAddress: ip,
      userAgent,
    })

    log.info('[EXPORT] Client report generated', {
      requestId,
      salonId: tenant.salonId,
      format,
      scope,
      totalRecords: filteredClients.length,
    })

    const contentType =
      format === 'xlsx'
        ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
        : 'application/pdf'

    const responseHeaders = createRateLimitHeaders(rateLimitResult)
    responseHeaders.set('Content-Type', contentType)
    responseHeaders.set(
      'Content-Disposition',
      `attachment; filename="${filename}"; filename*=UTF-8''${encodeURIComponent(filename)}`
    )
    responseHeaders.set('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0')
    responseHeaders.set('Pragma', 'no-cache')
    responseHeaders.set('X-Content-Type-Options', 'nosniff')
    responseHeaders.set('X-Export-Count', String(filteredClients.length))
    responseHeaders.set('X-Request-Id', requestId)

    return new NextResponse(new Uint8Array(buffer), {
      status: 200,
      headers: responseHeaders,
    })
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : 'Unknown error'
    log.error('[EXPORT] Failed to export clients', err instanceof Error ? err : undefined, {
      requestId,
      salonId: tenant.salonId,
      format,
      scope,
    })

    await writeExportAuditLog({
      requestId,
      userId: tenant.userId,
      salonId: tenant.salonId,
      status: 'ERROR',
      errorCode: 'EXPORT_GENERATION_FAILED',
      metadata: {
        format,
        scope,
        message: errorMessage.slice(0, 200),
      },
      durationMs: Date.now() - startTime,
      ipAddress: ip,
      userAgent,
    })

    return NextResponse.json(
      { error: 'Não foi possível gerar o relatório no momento. Tente novamente.' },
      { status: 500 }
    )
  }
}
