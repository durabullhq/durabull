import { configureServerAnalytics, resetServerAnalyticsForTests } from '@durabull/analytics/server'

export interface SentEvent {
  event: string
  // biome-ignore lint/suspicious/noExplicitAny: every event has something else
  properties: Record<string, any>
}

/** For tests: analytics as in production, with a PostHog that only writes down what it is sent. */
export function recordPosthogForTests(key = 'phc_test') {
  const originalFetch = globalThis.fetch
  const posthog = {
    sent: [] as SentEvent[],
    isDown: false,
    stop() {
      globalThis.fetch = originalFetch
      resetServerAnalyticsForTests()
    },
  }
  configureServerAnalytics({
    enabled: true,
    collectEnabled: true,
    dedupeIdentifiedPosthogEvents: true,
    disclosureUrl: '',
    collectSigningSecret: null,
    hmacSecret: 'secret',
    durabullTelemetryPosthogKey: key,
    durabullTelemetryPosthogHost: null,
    appPosthogKey: key,
    appPosthogHost: null,
    cloudCollectUrl: 'https://collect.invalid',
    getRuntimeContext: () => ({
      authless: false,
      env_connections: false,
      environment: 'production',
      persistence: 'postgres',
      stateless: false,
      deployment: 'cloud',
      distribution: 'cloud',
    }),
    resolveAnonymousInstanceId: async () => 'instance',
  })
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    if (!String(url).includes('posthog.com')) return originalFetch(url, init)
    if (posthog.isDown) throw new TypeError('offline')
    posthog.sent.push(...JSON.parse(String(init?.body)).batch)
    return new Response(null, { status: 200 })
  }) as typeof fetch
  return posthog
}
