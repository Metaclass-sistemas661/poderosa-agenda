// ============================================================================
// CANONICAL HTTP SECURITY HEADERS & CSP CORE (Shared by next.config.js & TS)
// ============================================================================

/**
 * @returns {{ host: string, hostname: string, isExactHost: boolean }}
 */
function resolveSupabaseHost() {
  const raw = (process.env.NEXT_PUBLIC_SUPABASE_URL || '').trim()
  if (raw) {
    try {
      const parsed = new URL(raw)
      if (parsed.host && parsed.hostname !== 'placeholder.supabase.co') {
        return { host: parsed.host, hostname: parsed.hostname, isExactHost: true }
      }
    } catch {
      // ignore invalid URL and use fallback
    }
  }
  return { host: '*.supabase.co', hostname: '*.supabase.co', isExactHost: false }
}

/**
 * @param {{
 *   reportOnly?: boolean,
 *   reportUri?: string,
 *   nonce?: string,
 *   additionalImageDomains?: string[],
 *   additionalScriptDomains?: string[]
 * }} [options]
 * @returns {string}
 */
function buildCSPCore(options = {}) {
  const { host: supabaseHost, isExactHost } = resolveSupabaseHost()
  const isDev = process.env.NODE_ENV === 'development'
  const isProd = process.env.NODE_ENV === 'production'

  const scriptSources = [
    "'self'",
    isDev ? "'unsafe-eval'" : '',
    options.nonce ? `'nonce-${options.nonce}'` : "'unsafe-inline'",
    ...(options.additionalScriptDomains || []),
  ].filter(Boolean)

  const connectSources = [
    "'self'",
    `https://${supabaseHost}`,
    `wss://${supabaseHost}`,
    ...(!isExactHost ? ['https://*.supabase.co', 'wss://*.supabase.co'] : []),
    'https://viacep.com.br',
    isDev ? 'ws://localhost:*' : '',
    isDev ? 'http://localhost:*' : '',
  ].filter(Boolean)

  /** @type {Array<[string, string[]]>} */
  const entries = [
    ['default-src', ["'self'"]],
    ['script-src', scriptSources],
    ['script-src-attr', ["'none'"]],
    ['style-src', ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com']],
    [
      'img-src',
      [
        "'self'",
        'data:',
        'blob:',
        `https://${supabaseHost}`,
        'https://images.unsplash.com',
        'https://*.githubusercontent.com',
        ...(options.additionalImageDomains || []),
      ],
    ],
    ['font-src', ["'self'", 'https://fonts.gstatic.com', 'data:']],
    ['connect-src', connectSources],
    ['frame-src', ["'none'"]],
    ['frame-ancestors', ["'none'"]],
    ['object-src', ["'none'"]],
    ['base-uri', ["'self'"]],
    ['form-action', ["'self'"]],
    ['manifest-src', ["'self'"]],
    ['media-src', ["'self'", `https://${supabaseHost}`]],
    ['worker-src', ["'self'", 'blob:']],
  ]

  if (isProd) {
    entries.push(['upgrade-insecure-requests', []])
  }

  if (options.reportUri) {
    entries.push(['report-uri', [options.reportUri]])
  }

  return entries
    .map(([directive, values]) => (values.length > 0 ? `${directive} ${values.join(' ')}` : directive))
    .join('; ')
}

/**
 * @param {{ reportUri?: string, cspReportOnly?: boolean, nonce?: string }} [options]
 * @returns {Array<{ name: string, value: string, description: string }>}
 */
function getSecurityHeadersCore(options = {}) {
  const csp = buildCSPCore({
    reportUri: options.reportUri,
    nonce: options.nonce,
  })

  return [
    {
      name: options.cspReportOnly ? 'Content-Security-Policy-Report-Only' : 'Content-Security-Policy',
      value: csp,
      description: 'Previne XSS e injeção de conteúdo',
    },
    {
      name: 'Strict-Transport-Security',
      value: 'max-age=63072000; includeSubDomains; preload',
      description: 'Força HTTPS por 2 anos, incluindo subdomínios',
    },
    {
      name: 'X-Frame-Options',
      value: 'DENY',
      description: 'Previne embedding em iframes (clickjacking)',
    },
    {
      name: 'X-Content-Type-Options',
      value: 'nosniff',
      description: 'Previne MIME type sniffing',
    },
    {
      name: 'Referrer-Policy',
      value: 'strict-origin-when-cross-origin',
      description: 'Controla informações de referência enviadas',
    },
    {
      name: 'Permissions-Policy',
      value: [
        'camera=()',
        'microphone=()',
        'geolocation=()',
        'payment=()',
        'usb=()',
        'magnetometer=()',
        'accelerometer=()',
        'gyroscope=()',
        'display-capture=()',
        'picture-in-picture=()',
        'fullscreen=(self)',
        'interest-cohort=()',
      ].join(', '),
      description: 'Restringe acesso a APIs do browser',
    },
    {
      name: 'X-XSS-Protection',
      value: '1; mode=block',
      description: 'Proteção XSS para browsers legados',
    },
    {
      name: 'X-DNS-Prefetch-Control',
      value: 'on',
      description: 'Controla prefetch de DNS para performance',
    },
    {
      name: 'X-Download-Options',
      value: 'noopen',
      description: 'Previne abertura automática de downloads no IE',
    },
    {
      name: 'X-Permitted-Cross-Domain-Policies',
      value: 'none',
      description: 'Bloqueia políticas cross-domain para Flash/PDF',
    },
    {
      name: 'Cross-Origin-Opener-Policy',
      value: 'same-origin',
      description: 'Isola contexto de browsing de cross-origin',
    },
    {
      name: 'Cross-Origin-Resource-Policy',
      value: 'same-origin',
      description: 'Protege recursos de serem carregados cross-origin',
    },
  ]
}

/**
 * @returns {Array<{ key: string, value: string }>}
 */
function getProtectedRouteCacheHeadersCore() {
  return [
    {
      key: 'Cache-Control',
      value: 'no-store, no-cache, must-revalidate, max-age=0',
    },
    {
      key: 'Pragma',
      value: 'no-cache',
    },
    {
      key: 'Expires',
      value: '0',
    },
  ]
}

module.exports = {
  resolveSupabaseHost,
  buildCSPCore,
  getSecurityHeadersCore,
  getProtectedRouteCacheHeadersCore,
}
