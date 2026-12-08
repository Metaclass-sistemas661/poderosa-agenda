export const CANONICAL_PRODUCTION_SITE_URL = 'https://poderosaagenda.com.br'

function isLocalOrNonPublicHost(hostname: string): boolean {
  const clean = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (!clean) return true
  if (
    clean === 'localhost' ||
    clean === '127.0.0.1' ||
    clean === '0.0.0.0' ||
    clean === '::1' ||
    clean.endsWith('.localhost') ||
    clean.endsWith('.local') ||
    clean.endsWith('.internal') ||
    clean.endsWith('.test')
  ) {
    return true
  }
  return false
}

/**
 * Resolves the canonical public HTTPS site URL for transactional emails,
 * sitemaps, robots.txt, and external links — guaranteeing that a developer's
 * local `NEXT_PUBLIC_SITE_URL=http://localhost:3001` never leaks into user-facing emails.
 */
export function resolveCanonicalPublicSiteUrl(
  candidateUrl: string | null | undefined = process.env.NEXT_PUBLIC_SITE_URL
): string {
  const raw = (candidateUrl || '').trim()
  if (!raw) {
    return CANONICAL_PRODUCTION_SITE_URL
  }

  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'https:' || isLocalOrNonPublicHost(parsed.hostname)) {
      return CANONICAL_PRODUCTION_SITE_URL
    }
    return parsed.origin
  } catch {
    return CANONICAL_PRODUCTION_SITE_URL
  }
}
