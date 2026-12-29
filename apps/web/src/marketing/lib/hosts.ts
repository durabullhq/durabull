const MARKETING_ROUTE_PREFIX = '/~marketing'
const DEFAULT_MARKETING_HOSTS = ['durabull.io', 'www.durabull.io', 'localhost']

function configuredMarketingHosts(): string[] {
  const raw =
    typeof process !== 'undefined' && process.env?.DURABULL_MARKETING_HOSTS
      ? process.env.DURABULL_MARKETING_HOSTS
      : undefined
  if (!raw) return DEFAULT_MARKETING_HOSTS
  const parsed = raw
    .split(',')
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean)
  return parsed.length > 0 ? parsed : DEFAULT_MARKETING_HOSTS
}

export function isMarketingHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase()
  return configuredMarketingHosts().includes(normalized)
}

function isMarketingSurface(hostname: string): boolean {
  if (typeof document !== 'undefined') {
    const surface = document.documentElement?.dataset?.surface
    if (surface === 'marketing') return true
    if (surface === 'dashboard') return false
  }
  return isMarketingHost(hostname)
}

export const marketingRewrite = {
  input: ({ url }: { url: URL }) => {
    if (
      isMarketingSurface(url.hostname) &&
      !url.pathname.startsWith(`${MARKETING_ROUTE_PREFIX}/`) &&
      url.pathname !== MARKETING_ROUTE_PREFIX
    ) {
      const next = new URL(url)
      next.pathname = MARKETING_ROUTE_PREFIX + url.pathname
      return next
    }
  },
  output: ({ url }: { url: URL }) => {
    if (
      url.pathname === MARKETING_ROUTE_PREFIX ||
      url.pathname.startsWith(`${MARKETING_ROUTE_PREFIX}/`)
    ) {
      const next = new URL(url)
      next.pathname = url.pathname.slice(MARKETING_ROUTE_PREFIX.length) || '/'
      return next
    }
  },
}
