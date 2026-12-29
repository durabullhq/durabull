/**
 * Names reserved for the demo accounts that visitors of the public site borrow (docs/adr/0004).
 *
 * Every demo organization and user id starts with this. Better Auth makes up the ids of customers,
 * so nobody can create one, and code that must leave demo accounts alone needs no query.
 */
const DEMO_ID_PREFIX = 'durabull-demo-'

export function demoOrganizationId(leaseId: string): string {
  return `${DEMO_ID_PREFIX}org-${leaseId}`
}

export function demoUserId(leaseId: string, name = 'visitor'): string {
  return `${DEMO_ID_PREFIX}user-${leaseId}-${name}`
}

/** For organization and user ids alike. */
export function isDemoAccountId(id: string | null | undefined): boolean {
  return typeof id === 'string' && id.startsWith(DEMO_ID_PREFIX)
}

/** For `LIKE`: has no wildcard of its own. */
export const DEMO_ID_PATTERN = `${DEMO_ID_PREFIX}%`

const DEMO_REDIS_HOST = 'durabull-demo.invalid'

/**
 * Stored instead of a Redis URL. It names the visit, not a database or a password, so the row holds
 * no secret and means nothing to another process or after the visit. `.invalid` never resolves
 * (RFC 2606), so whatever does not know demo accounts reports it as unreachable.
 */
export function demoRedisUrl(leaseId: string): string {
  return `redis://${DEMO_REDIS_HOST}/${leaseId}`
}

/**
 * By host, so that port, password or capitals make no difference. An exotic spelling can still get
 * past, and then leads nowhere: only `leaseIdFromDemoRedisUrl` leads to a store, and it is strict.
 */
export function isDemoRedisUrl(url: string): boolean {
  try {
    return new URL(url.trim()).hostname.toLowerCase().replace(/\.$/, '') === DEMO_REDIS_HOST
  } catch {
    return false
  }
}

export function leaseIdFromDemoRedisUrl(url: string): string | null {
  const id = /^redis:\/\/durabull-demo\.invalid\/([a-z0-9]+)$/.exec(url)?.[1]
  return id ?? null
}
