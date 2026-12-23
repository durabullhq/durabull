import { SITE_URL } from '@/marketing/lib/config'

declare global {
  interface Window {
    dataLayer?: unknown[]
    gtag?: (...args: unknown[]) => void
  }
}

const CANONICAL_PRODUCTION_ANALYTICS_HOST = 'durabull.io'

export function isCanonicalAnalyticsHost(hostname: string, siteUrl = SITE_URL): boolean {
  try {
    const normalized = hostname.trim().toLowerCase()
    return (
      normalized === CANONICAL_PRODUCTION_ANALYTICS_HOST &&
      normalized === new URL(siteUrl).hostname.toLowerCase()
    )
  } catch {
    return false
  }
}

export function createGtagShim(target: Window = window): (...args: unknown[]) => void {
  target.dataLayer ??= []
  // gtag.js inspects Arguments objects in dataLayer and silently ignores plain Arrays.
  return function gtag() {
    // biome-ignore lint/complexity/noArguments: gtag.js requires Arguments objects in dataLayer
    target.dataLayer?.push(arguments)
  }
}

export function startGoogleAnalytics(measurementId: string) {
  const script = document.createElement('script')
  script.id = 'durabull-google-analytics'
  script.async = true
  script.src = `https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(measurementId)}`
  document.head.append(script)

  window.gtag = createGtagShim(window)
  window.gtag('js', new Date())
  window.gtag('config', measurementId)
}
