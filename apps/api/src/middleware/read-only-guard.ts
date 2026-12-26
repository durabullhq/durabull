import { createMiddleware } from 'hono/factory'
import { canOperate, getOrgRole } from './org-role'

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

/**
 * State-changing requests that are open to every member, viewers included.
 * They touch only the caller's own settings, or Durabull's own bookkeeping.
 */
export const OPEN_TO_VIEWERS: ReadonlyArray<{ method: string; path: RegExp }> = [
  // The signed-in user's own theme.
  { method: 'PUT', path: /^\/api\/user-settings\/?$/ },
  // Looks for queue names in Redis. Opening the queue list does the same on its own.
  { method: 'POST', path: /^\/api\/c\/[^/]+\/queues\/discovery\/?$/ },
  // Counts that an upgrade prompt was shown.
  { method: 'POST', path: /^\/api\/billing\/events\/upgrade-prompt\/?$/ },
]

export const READ_ONLY_ROLE_BODY = {
  error: 'Forbidden',
  message:
    'Your role lets you look at this organization but not change it. Ask an owner or admin if you need to.',
  code: 'read_only_role',
} as const

export const NOT_A_MEMBER_BODY = {
  error: 'Forbidden',
  message: 'You are no longer a member of this organization.',
  code: 'not_a_member',
} as const

/**
 * Refuses every state-changing request from someone who may only read. Mounted
 * once, before all signed-in routes, so a new route is closed to viewers until
 * it is listed above; no route has to remember its own check. It costs one
 * role lookup per change, shared with the route's own checks, and none per read.
 *
 * Requests with no user or no active organization pass: the routes answer those
 * themselves, and without an organization there is nothing of it to change.
 */
export const readOnlyRoleGuard = createMiddleware(async (c, next) => {
  if (READ_METHODS.has(c.req.method)) return next()
  if (!c.get('user') || !c.get('organizationId')) return next()
  if (OPEN_TO_VIEWERS.some((r) => r.method === c.req.method && r.path.test(c.req.path))) {
    return next()
  }
  if (await canOperate(c)) return next()
  return c.json((await getOrgRole(c)) === null ? NOT_A_MEMBER_BODY : READ_ONLY_ROLE_BODY, 403)
})
