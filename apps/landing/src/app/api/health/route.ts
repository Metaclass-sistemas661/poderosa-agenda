import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function GET() {
  const timestamp = new Date().toISOString()
  const hasSupabaseUrl = Boolean(process.env.NEXT_PUBLIC_SUPABASE_URL)
  const hasAnonKey = Boolean(process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY)

  if (!hasSupabaseUrl || !hasAnonKey) {
    return NextResponse.json(
      {
        status: 'degraded',
        service: 'poderosa-agenda',
        timestamp,
        checks: { config: 'error', database: 'unknown' },
      },
      { status: 503 }
    )
  }

  try {
    const supabase = await createClient()
    // Sem `head: true`: respostas HEAD suprimem o corpo e ocultam `error.code` (ex.: 42501).
    const { error } = await supabase
      .from('salons')
      .select('id')
      .limit(1)
      .abortSignal(AbortSignal.timeout(5000))

    if (error) {
      // 42501 (permission denied) e PGRST116 (0 linhas) provam chave aceita e PostgreSQL ativo.
      const isExpectedDbResponse = error.code === 'PGRST116' || error.code === '42501'
      if (!isExpectedDbResponse) {
        return NextResponse.json(
          {
            status: 'degraded',
            service: 'poderosa-agenda',
            timestamp,
            checks: { config: 'ok', database: 'error' },
          },
          { status: 503 }
        )
      }
    }

    return NextResponse.json(
      {
        status: 'ok',
        service: 'poderosa-agenda',
        timestamp,
        checks: { config: 'ok', database: 'ok' },
      },
      { status: 200 }
    )
  } catch {
    return NextResponse.json(
      {
        status: 'degraded',
        service: 'poderosa-agenda',
        timestamp,
        checks: { config: 'ok', database: 'error' },
      },
      { status: 503 }
    )
  }
}
