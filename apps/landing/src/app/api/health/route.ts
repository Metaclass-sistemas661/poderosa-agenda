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
    const supabase = createClient()
    const { error } = await supabase
      .from('salons')
      .select('id', { head: true, count: 'exact' })
      .limit(1)

    if (error && error.code !== 'PGRST116') {
      const isConnectionError =
        !error.code ||
        error.message.includes('fetch failed') ||
        error.message.includes('timeout')

      if (isConnectionError) {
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
