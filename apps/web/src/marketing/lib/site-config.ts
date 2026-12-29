import { SITE_CONFIG_PATH, type SiteConfig } from '../../../server/site-config'

let loading: Promise<SiteConfig | null> | undefined

/** What the server is configured for, asked once per page. Null if it does not answer. */
export function loadSiteConfig(): Promise<SiteConfig | null> {
  loading ??= fetch(SITE_CONFIG_PATH)
    .then((response) => (response.ok ? (response.json() as Promise<SiteConfig>) : null))
    .catch(() => null)
  return loading
}
