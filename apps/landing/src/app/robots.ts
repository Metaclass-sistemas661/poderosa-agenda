import type { MetadataRoute } from 'next'
import { resolveCanonicalPublicSiteUrl } from '@/lib/site-url'

export default function robots(): MetadataRoute.Robots {
  const baseUrl = resolveCanonicalPublicSiteUrl()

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
