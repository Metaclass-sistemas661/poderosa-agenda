import type { MetadataRoute } from 'next'

export default function robots(): MetadataRoute.Robots {
  const baseUrl = (process.env.NEXT_PUBLIC_SITE_URL || 'https://poderosaagenda.com.br').replace(/\/+$/, '')

  return {
    rules: [
      {
        userAgent: '*',
        allow: ['/', '/ajuda', '/contato', '/privacidade', '/status', '/termos', '/cadastro'],
        disallow: ['/admin/', '/salon/', '/dashboard/', '/api/'],
      },
    ],
    sitemap: `${baseUrl}/sitemap.xml`,
  }
}
