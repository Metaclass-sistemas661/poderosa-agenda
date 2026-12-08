// ============================================================================
// SECURITY HEADERS — ENTERPRISE-GRADE HTTP SECURITY HEADERS
// ============================================================================
// Fachada TypeScript tipada sobre o núcleo canônico compartilhado com
// next.config.js (./headers-core.js), garantindo fonte única de verdade (DRY)
// para CSP e todos os headers de segurança HTTP.
// ============================================================================

import {
    buildCSPCore,
    getProtectedRouteCacheHeadersCore,
    getSecurityHeadersCore,
} from './headers-core'

export interface SecurityHeaderConfig {
    name: string
    value: string
    description: string
}

export interface CSPDirectives {
    [key: string]: string[]
}

export interface NextJsHeader {
    key: string
    value: string
}

export function buildCSP(options?: {
    reportOnly?: boolean
    reportUri?: string
    nonce?: string
    additionalImageDomains?: string[]
    additionalScriptDomains?: string[]
}): string {
    return buildCSPCore(options)
}

export function getSecurityHeaders(options?: {
    reportUri?: string
    cspReportOnly?: boolean
    nonce?: string
}): SecurityHeaderConfig[] {
    return getSecurityHeadersCore(options)
}

export function toNextJsFormat(headers: SecurityHeaderConfig[]): NextJsHeader[] {
    return headers.map((h) => ({
        key: h.name,
        value: h.value,
    }))
}

export function getNextJsSecurityHeaders(): Array<{
    source: string
    headers: NextJsHeader[]
}> {
    const allHeaders = toNextJsFormat(getSecurityHeaders())
    const strictHeaders = getProtectedRouteCacheHeadersCore()

    return [
        {
            source: '/(.*)',
            headers: allHeaders,
        },
        {
            source: '/salon/(.*)',
            headers: strictHeaders,
        },
        {
            source: '/admin/(.*)',
            headers: strictHeaders,
        },
        {
            source: '/api/(.*)',
            headers: [
                ...strictHeaders,
                {
                    key: 'X-Content-Type-Options',
                    value: 'nosniff',
                },
            ],
        },
    ]
}

export function applySecurityHeadersToResponse(
    response: import('next/server').NextResponse,
    options?: {
        nonce?: string
        requestId?: string
    }
): import('next/server').NextResponse {
    const headers = getSecurityHeaders({ nonce: options?.nonce })

    for (const header of headers) {
        response.headers.set(header.name, header.value)
    }

    if (options?.requestId) {
        response.headers.set('X-Request-Id', options.requestId)
    }

    response.headers.set('X-Response-Time', new Date().toISOString())

    return response
}

export function analyzeSecurityHeaders(headers: SecurityHeaderConfig[]): {
    score: number
    grade: 'A+' | 'A' | 'B' | 'C' | 'D' | 'F'
    missing: string[]
    present: string[]
} {
    const CRITICAL_HEADERS = [
        'Content-Security-Policy',
        'Strict-Transport-Security',
        'X-Frame-Options',
        'X-Content-Type-Options',
        'Referrer-Policy',
        'Permissions-Policy',
    ]

    const BONUS_HEADERS = [
        'Cross-Origin-Opener-Policy',
        'Cross-Origin-Resource-Policy',
        'Cross-Origin-Embedder-Policy',
    ]

    const presentNames = headers.map((h) => h.name)
    const present = CRITICAL_HEADERS.filter((h) => presentNames.includes(h))
    const missing = CRITICAL_HEADERS.filter((h) => !presentNames.includes(h))
    const bonusPresent = BONUS_HEADERS.filter((h) => presentNames.includes(h))

    const criticalScore = (present.length / CRITICAL_HEADERS.length) * 80
    const bonusScore = (bonusPresent.length / BONUS_HEADERS.length) * 20
    const score = Math.round(criticalScore + bonusScore)

    let grade: 'A+' | 'A' | 'B' | 'C' | 'D' | 'F'
    if (score >= 95) grade = 'A+'
    else if (score >= 80) grade = 'A'
    else if (score >= 65) grade = 'B'
    else if (score >= 50) grade = 'C'
    else if (score >= 35) grade = 'D'
    else grade = 'F'

    return { score, grade, missing, present }
}
