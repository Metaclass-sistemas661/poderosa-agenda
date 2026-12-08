// ============================================================================
// NEXT.JS 15 CONFIGURATION — ENTERPRISE-GRADE SECURITY
// ============================================================================
// Usa o núcleo canônico de headers HTTP (src/lib/security/headers-core.js)
// compartilhado com o middleware TypeScript para evitar qualquer divergência.
// ============================================================================

const {
  resolveSupabaseHost,
  getSecurityHeadersCore,
  getProtectedRouteCacheHeadersCore,
} = require('./src/lib/security/headers-core')

const { hostname: supabaseHostname, isExactHost } = resolveSupabaseHost()

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  outputFileTracingRoot: __dirname,

  // Next.js 15 canonical top-level externals & output file tracing
  serverExternalPackages: ['pdfkit', 'exceljs'],
  outputFileTracingIncludes: {
    '/api/salon/clients/export': [
      './node_modules/generator-function/**/*',
      './node_modules/async-function/**/*',
      './node_modules/pdfkit/**/*',
      './node_modules/exceljs/**/*',
    ],
  },

  // Otimizador de imagens restrito ao projeto Supabase real (sem wildcard aberto em produção)
  images: {
    dangerouslyAllowSVG: false,
    contentDispositionType: 'attachment',
    contentSecurityPolicy: "default-src 'self'; script-src 'none'; sandbox;",
    remotePatterns: [
      {
        protocol: 'https',
        hostname: 'images.unsplash.com',
      },
      {
        protocol: 'https',
        hostname: supabaseHostname,
      },
      ...(!isExactHost
        ? [
            {
              protocol: 'https',
              hostname: '*.supabase.co',
            },
          ]
        : []),
    ],
    formats: ['image/avif', 'image/webp'],
  },

  async headers() {
    const securityHeaders = getSecurityHeadersCore().map((h) => ({
      key: h.name,
      value: h.value,
    }))
    const protectedHeaders = getProtectedRouteCacheHeadersCore()

    return [
      {
        source: '/(.*)',
        headers: securityHeaders,
      },
      {
        source: '/salon/(.*)',
        headers: protectedHeaders,
      },
      {
        source: '/admin/(.*)',
        headers: protectedHeaders,
      },
      {
        source: '/api/(.*)',
        headers: [
          ...protectedHeaders,
          {
            key: 'X-Content-Type-Options',
            value: 'nosniff',
          },
        ],
      },
    ]
  },

  async redirects() {
    return [
      {
        source: '/auth/login',
        destination: '/login',
        permanent: true,
      },
      {
        source: '/auth/cadastro',
        destination: '/cadastro',
        permanent: true,
      },
      {
        source: '/auth/esqueci-senha',
        destination: '/esqueci-senha',
        permanent: true,
      },
      {
        source: '/auth/redefinir-senha',
        destination: '/redefinir-senha',
        permanent: true,
      },
    ]
  },
}

module.exports = nextConfig
