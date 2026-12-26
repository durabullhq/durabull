import { createMiddleware } from 'hono/factory'

/**
 * Drops the cookie that caches a session for five minutes from requests that change an
 * organization. Better Auth believes it over the database and does not check that it belongs to
 * the session token, so it can name an organization that is no longer active, or another person.
 * Mounted before everything else on these routes, so that the paused-seat guard, Better Auth and
 * the activity log all decide by the same session: the one in the database.
 */
export const uncachedOrganizationSession = createMiddleware(async (c, next) => {
  const cookie = c.req.raw.headers.get('cookie')
  if (c.req.method === 'POST' && cookie?.includes('session_data')) {
    const headers = new Headers(c.req.raw.headers)
    // One cookie, or several parts of it. Its prefix depends on the deployment.
    const kept = cookie.split(';').filter((part) => !part.split('=')[0]?.includes('session_data'))
    headers.set('cookie', kept.join(';').trim())
    c.req.raw = new Request(c.req.raw, { headers })
  }
  await next()
})
