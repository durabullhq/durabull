import posthog from 'posthog-js'
import { WEB_APP_URL } from '@/marketing/lib/config'
import { isCanonicalAnalyticsHost, startGoogleAnalytics } from '@/marketing/lib/google-analytics'
import { loadSiteConfig } from '@/marketing/lib/site-config'

function startPosthog(key: string) {
  posthog.init(key, {
    api_host: `${WEB_APP_URL.replace(/\/$/, '')}/ingest`,
    ui_host: 'https://us.posthog.com',
    defaults: '2025-05-24',
    persistence: 'localStorage+cookie',
    cross_subdomain_cookie: true,
    // The docs and marketing site shares the product's PostHog project. Tag every event so
    // product insights can exclude site visitors from active-user counts.
    before_send: (event) => {
      if (event) {
        event.properties = { ...event.properties, surface: 'docs' }
      }
      return event
    },
  })
}

let started = false
let markPosthogReady: () => void

/** Resolves once PostHog has started, so never where it is not configured. */
export const posthogReady = new Promise<void>((resolve) => {
  markPosthogReady = resolve
})

/** Never holds up a link: a click before PostHog has started is sent as soon as it has. */
export function captureOnSite(event: string, properties: Record<string, string>): void {
  posthogReady.then(() => posthog.capture(event, properties)).catch(() => {})
}

/** Starts the analytics that the server is configured for, if any. */
export async function startSiteAnalytics(hostname = window.location.hostname): Promise<void> {
  // Previews and copies of the site must not count as visits to it.
  if (started || !isCanonicalAnalyticsHost(hostname)) return
  started = true
  try {
    const config = await loadSiteConfig()
    if (!config) return
    if (config.posthogKey) {
      startPosthog(config.posthogKey)
      markPosthogReady()
    }
    if (config.gaMeasurementId) startGoogleAnalytics(config.gaMeasurementId)
  } catch {
    // The site works the same without analytics.
  }
}
