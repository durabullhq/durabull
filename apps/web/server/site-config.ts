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
}

/** Everything in here is public: it is sent to every visitor. */
export function readSiteConfig(env: Record<string, string | undefined>): SiteConfig {
  return {
    posthogKey: env.POSTHOG_KEY?.trim() || null,
    gaMeasurementId: env.GA_MEASUREMENT_ID?.trim() || null,
  }
}
