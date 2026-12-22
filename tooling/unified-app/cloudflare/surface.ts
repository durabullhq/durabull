import type { Surface } from '../../../apps/web/server/site'

const COOKIE = 'durabull_surface'

function parseHosts(raw: unknown): string[] {
  return typeof raw === 'string'
    ? raw
        .split(',')
        .map((host) => host.trim().toLowerCase())
        .filter(Boolean)
    : []
}

/**
 * Production tells the public site and the dashboard apart by hostname. A test
 * deployment only has the one hostname its platform gives it, so there `?surface=site`
 * and `?surface=app` switch between the two and a cookie remembers the choice.
 */
function isShared(hostname: string): boolean {
  return (
    hostname.endsWith('.workers.dev') ||
    hostname.endsWith('.onrender.com') ||
    hostname === 'localhost'
  )
}

export function createSurfaceSelector(siteHosts: unknown) {
  const sites = new Set(parseHosts(siteHosts))
  return (url: URL, request: Request): Surface => {
    if (sites.has(url.hostname)) return 'site'
    if (!isShared(url.hostname)) return 'app'
    return new RegExp(`(?:^|;\\s*)${COOKIE}=site(?:;|$)`).test(request.headers.get('Cookie') ?? '')
      ? 'site'
      : 'app'
  }
}

export function surfaceSwitch(url: URL): Response | null {
  const wanted = url.searchParams.get('surface')
  if (!isShared(url.hostname) || (wanted !== 'site' && wanted !== 'app')) return null
  url.searchParams.delete('surface')
  return new Response(null, {
    status: 302,
    headers: {
      'Cache-Control': 'no-store',
      Location: `${url.pathname.replace(/^\/+/, '/')}${url.search}`,
      'Set-Cookie': `${COOKIE}=${wanted}; Path=/; Max-Age=86400; SameSite=Lax`,
    },
  })
}
