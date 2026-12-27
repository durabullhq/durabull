/**
 * Where the demo lives. Organization slugs share the first path segment and
 * may already be called "demo", but never hold a "~" (see setup-organization).
 * server/site.ts repeats this path to keep search engines out.
 */
export const DEMO_PATH = '/~demo'

const ORIGIN_KEY = 'durabull:demo-organization'

export function isDemoPath(pathname: string): boolean {
  return pathname === DEMO_PATH || pathname.startsWith(`${DEMO_PATH}/`)
}

/** Whether this page is the demo. It is entered and left by loading a page. */
export function isDemo(): boolean {
  return typeof window !== 'undefined' && isDemoPath(window.location.pathname)
}

/** Link to the demo for someone signed in, so that it can lead them back. */
export function demoHref(orgSlug: string): string {
  return `${DEMO_PATH}?org=${encodeURIComponent(orgSlug)}`
}

/**
 * The demo makes no requests, so it cannot ask who is signed in. The link that
 * opened it says so instead, and this tab remembers it across refreshes.
 */
export function rememberDemoOrigin(location: Location, storage: Storage): void {
  if (location.pathname.replace(/\/$/, '') !== DEMO_PATH) return
  const orgSlug = new URLSearchParams(location.search).get('org')
  if (orgSlug) storage.setItem(ORIGIN_KEY, orgSlug)
  else storage.removeItem(ORIGIN_KEY)
}

export function demoExits(): { signedIn: boolean; connect: string; leave: string } {
  let orgSlug: string | null = null
  try {
    orgSlug = window.sessionStorage.getItem(ORIGIN_KEY)
  } catch {
    // Storage is blocked: offer what a new visitor gets.
  }
  // Encoding also keeps a crafted slug from pointing to another site.
  const home = orgSlug ? `/${encodeURIComponent(orgSlug)}` : null
  return home
    ? { signedIn: true, connect: `${home}/connections?create=1`, leave: home }
    : { signedIn: false, connect: '/signup', leave: '/login' }
}
