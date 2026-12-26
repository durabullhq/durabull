import { billingRepository, eq, getDb, invitation } from '@durabull/dal'
import { createMiddleware } from 'hono/factory'
import { shouldCheckStoredBillingProtections } from '../billing/config'
import { isMemberSuspended } from '../billing/entitlements'
import { getAuth } from '../lib/auth'
import { MEMBER_SUSPENDED_BODY } from './auth'

/**
 * Better Auth organization actions a member whose seat is paused may still
 * take: they only affect the caller's own membership or other organizations.
 * Every other state-changing action is denied, so a new or renamed Better Auth
 * endpoint is blocked by default.
 */
const ALLOWED_WHILE_SUSPENDED = new Set([
  'leave',
  'set-active',
  'set-active-team',
  'accept-invitation',
  'reject-invitation',
  'create',
  'check-slug',
])

/** Whether a suspended member is denied this Better Auth organization action. */
export function isDeniedWhileSuspended(method: string, action: string): boolean {
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return false
  if (action.startsWith('get-') || action.startsWith('list-')) return false
  return !ALLOWED_WHILE_SUSPENDED.has(action)
}

/** Better Auth cancels an invitation in the organization that sent it, whatever else is named. */
async function organizationOfInvitation(invitationId: unknown): Promise<string | undefined> {
  if (typeof invitationId !== 'string') return undefined
  const db = await getDb()
  const [row] = await db
    .select({ organizationId: invitation.organizationId })
    .from(invitation)
    .where(eq(invitation.id, invitationId))
    .limit(1)
  return row?.organizationId
}

/** Whether the caller's seat is paused in the organization Better Auth is going to change. */
async function isPausedFor(
  action: string,
  body: { organizationId?: unknown; invitationId?: unknown } | null,
  userId: string
): Promise<boolean> {
  if (action === 'cancel-invitation') {
    const organizationId = await organizationOfInvitation(body?.invitationId)
    return organizationId !== undefined && isMemberSuspended(organizationId, userId)
  }
  if (typeof body?.organizationId === 'string' && body.organizationId) {
    return isMemberSuspended(body.organizationId, userId)
  }
  // Without a name (or with an empty one) Better Auth takes the active organization. The caller
  // can have an old cookie or a second request change which one that is, so any paused seat counts.
  return billingRepository.isMemberSuspendedAnywhere(userId)
}

/**
 * Suspended members keep their session but must not act on the organization
 * through Better Auth's own endpoints (invite, change roles, remove members),
 * which bypass the API's session middleware. Leaving, switching organizations
 * and accepting invitations elsewhere stay available.
 */
export const suspendedMemberAuthGuard = createMiddleware(async (c, next) => {
  if (!shouldCheckStoredBillingProtections()) return next()
  // A raw request can carry a fragment, which Better Auth drops.
  const action = c.req.path.split('/organization/')[1]?.split('#')[0]
  if (!action || !isDeniedWhileSuspended(c.req.method, action)) return next()

  // Better Auth also reads forms whose type ends in "json"; this check only reads JSON.
  const contentType = c.req.header('content-type')?.split(';')[0]?.trim().toLowerCase()
  if (contentType !== 'application/json') {
    return c.json({ error: 'Unsupported Media Type', message: 'Send this request as JSON.' }, 415)
  }

  const auth = await getAuth()
  // The cached session lives in a cookie of its own, and the request decides whether Better Auth
  // uses it. Cookies of two accounts could be mixed, so both have to name the same person.
  const headers = c.req.raw.headers
  const cached = await auth.api.getSession({ headers })
  const session = await auth.api.getSession({ headers, query: { disableCookieCache: true } })
  if (session?.user.id !== cached?.user.id) return c.json({ error: 'Unauthorized' }, 401)
  if (!session) return next()
  type Body = { organizationId?: unknown; invitationId?: unknown } | null
  let body: Body = null
  try {
    body = (await c.req.raw.clone().json()) as Body
  } catch {
    // Better Auth refuses a body that is not valid JSON.
  }
  if (await isPausedFor(action, body, session.user.id)) return c.json(MEMBER_SUSPENDED_BODY, 403)
  return next()
})
