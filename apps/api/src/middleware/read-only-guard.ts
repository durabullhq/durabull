import { createMiddleware } from 'hono/factory'
import { canOperate } from './org-role'

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

/**
 * State-changing requests that are open to every member, viewers included.
 * They touch only the caller's own settings, or Durabull's own bookkeeping.
 */
export const OPEN_TO_VIEWERS: ReadonlyArray<{ method: string; path: RegExp }> = [
  // The signed-in user's own theme.
  { method: 'PUT', path: /^\/api\/user-settings\/?$/ },
  // The signed-in user's own weekly summary, which covers every organization they manage.
  { method: 'PUT', path: /^\/api\/user-settings\/weekly-email\/?$/ },
  // Sends one PING. Opening the state of a private connection does it on its own.
  { method: 'POST', path: /^\/api\/connectors\/[^/]+\/check\/?$/ },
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

/**
 * Refuses every state-changing request from someone who may only read. Mounted
 * once, before all signed-in routes, so a new route is closed to viewers until
 * it is listed above; no route has to remember its own check. The role is the
 * one the session check has just read, so this costs no query of its own.
 *
 * Requests with no user or no active organization pass, which includes people
 * whose organization is withheld (`organizationRefusal`): `requireOrganization`
 * tells them why, and without an organization there is nothing of it to change.
 */
export const readOnlyRoleGuard = createMiddleware(async (c, next) => {
  if (READ_METHODS.has(c.req.method)) return next()
  if (!c.get('user') || !c.get('organizationId')) return next()
  if (OPEN_TO_VIEWERS.some((r) => r.method === c.req.method && r.path.test(c.req.path))) {
    return next()
  }
  if (await canOperate(c)) return next()
  return c.json(READ_ONLY_ROLE_BODY, 403)
})
