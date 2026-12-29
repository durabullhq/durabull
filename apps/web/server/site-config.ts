/**
 * Settings of the public site that belong to whoever runs it. The pages are rendered at build time
 * and published in one image for everybody, so they ask the server for these when they open.
 *
 * Kept in this directory because the image is built from it without the rest of the website.
 */
export const SITE_CONFIG_PATH = '/api/site-config'

export interface SiteConfig {
  posthogKey: string | null
  gaMeasurementId: string | null
  /** Where the live demo runs, or null for the one that runs in the browser alone. */
  liveDemoUrl: string | null
}

/** The API checks the setting when it starts (`apps/api/src/demo/config.ts`). */
function liveDemoUrl(host: string | undefined): string | null {
  const name = host?.trim().toLowerCase()
  if (!name) return null
  const isLocal = /^([^:]+\.)?localhost(:\d+)?$/.test(name)
  return isLocal ? `http://${name}` : `https://${name.replace(/:\d+$/, '')}`
}

/** Everything in here is public: it is sent to every visitor. */
export function readSiteConfig(env: Record<string, string | undefined>): SiteConfig {
  return {
    posthogKey: env.POSTHOG_KEY?.trim() || null,
    gaMeasurementId: env.GA_MEASUREMENT_ID?.trim() || null,
    liveDemoUrl: liveDemoUrl(env.DURABULL_DEMO_HOST),
  }
}
