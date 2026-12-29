import type { Auth } from '@durabull/auth'
import { billingRepository } from '@durabull/dal'
import { env } from '@durabull/env'
import type { Session, User } from 'better-auth/types'
import type { Context } from 'hono'
import { createMiddleware } from 'hono/factory'
import { isMemberSuspended } from '../billing/entitlements'
import { isDemoRequest, setDemoIdentity } from '../demo/visitor'
import { getAuthlessContext, isAuthlessMode } from '../lib/authless'
import { rememberOrgRole } from './org-role'

// Extended session type that includes organization plugin fields
interface SessionWithOrg extends Session {
  activeOrganizationId?: string | null
}

interface OrganizationContext {
  id: string
  name: string
  slug: string
}

// Extend Hono's context to include session, user, and organization
declare module 'hono' {
  interface ContextVariableMap {
    user: User | null
    session: SessionWithOrg | null
    organizationId: string | null
    organization: OrganizationContext | null
    /** Why the session's active organization is withheld, or null when it is not. */
    organizationRefusal: OrganizationRefusal | null
  }
}

export const UNAUTHORIZED_BODY = {
  error: 'Unauthorized',
  message: 'You must be logged in to access this resource',
} as const

export const MEMBER_SUSPENDED_BODY = {
  error: 'Forbidden',
  code: 'member_suspended',
  message:
    'Your access to this organization is paused because it is above its plan’s member limit. Ask the organization owner to restore your seat or upgrade.',
} as const

export const NOT_A_MEMBER_BODY = {
  error: 'Forbidden',
  code: 'not_a_member',
  message: 'You are no longer a member of this organization.',
} as const

type OrganizationRefusal = typeof MEMBER_SUSPENDED_BODY | typeof NOT_A_MEMBER_BODY

/**
 * A session names its active organization for days, so it outlives a removal
 * from that organization. Removal and seat suspension both apply immediately:
 * the organization is withheld rather than trusting a stale session.
 */
export async function resolveActiveOrganization(
  c: Context,
  userId: string,
  organizationId: string | null
): Promise<{ organizationId: string | null; refusal: OrganizationRefusal | null }> {
  if (!organizationId) return { organizationId: null, refusal: null }
  const [membership, suspended] = await Promise.all([
    billingRepository.findMembership(organizationId, userId),
    isMemberSuspended(organizationId, userId),
  ])
  if (!membership) return { organizationId: null, refusal: NOT_A_MEMBER_BODY }
  if (suspended) return { organizationId: null, refusal: MEMBER_SUSPENDED_BODY }
  rememberOrgRole(c, organizationId, userId, membership.role)
  return { organizationId, refusal: null }
}

/**
 * Creates a session middleware that injects user session information into the Hono context.
 * This middleware fetches the session from Better Auth and makes it available via:
 * - c.get("user") - The authenticated user or null
 * - c.get("session") - The session object or null
 * - c.get("organizationId") - The active organization ID or null
 *
 * This middleware does NOT block unauthenticated requests - it simply injects session info.
 * Use `requireAuth` middleware if you want to protect routes.
 */
export function createSessionMiddleware(auth?: Auth) {
  return createMiddleware(async (c, next) => {
    if (isAuthlessMode()) {
      const context = await getAuthlessContext()
      c.set('user', context.user)
      c.set('session', context.session)
      c.set('organizationId', context.organization.id)
      c.set('organization', context.organization)
      return next()
    }

    if (isDemoRequest(c)) {
      setDemoIdentity(c)
      return next()
    }

    if (!auth) {
      return c.json(
        {
          error: 'Service Unavailable',
          message: 'Authentication service is not configured.',
        },
        503
      )
    }

    const session = await auth.api.getSession({ headers: c.req.raw.headers })

    if (!session) {
      // Only log in development to avoid leaking request patterns in production
      if (env.NODE_ENV !== 'production') {
        console.log('🔓 No session found for request:', c.req.path)
      }
      c.set('user', null)
      c.set('session', null)
      c.set('organizationId', null)
      c.set('organization', null)
      return next()
    }

    // Extract activeOrganizationId from the session (added by organization plugin)
    const sessionWithOrg = session.session as SessionWithOrg
    const organizationId = sessionWithOrg.activeOrganizationId ?? null

    // Only log session info in development - avoid logging PII in production
    if (env.NODE_ENV !== 'production') {
      console.log('🔐 Session found:', {
        path: c.req.path,
        userId: session.user.id,
        organizationId,
      })
    }
    c.set('user', session.user)
    c.set('session', sessionWithOrg)
    const active = await resolveActiveOrganization(c, session.user.id, organizationId)
    c.set('organizationRefusal', active.refusal)
    c.set('organizationId', active.organizationId)
    c.set('organization', null)
    return next()
  })
}

/**
 * Creates an authentication guard middleware that requires a valid session.
 * Returns 401 Unauthorized if no session is found.
 *
 * Use this to protect routes that require authentication.
 * Should be used AFTER the session middleware has run.
 */
export function createRequireAuthMiddleware(auth?: Auth) {
  return createMiddleware(async (c, next) => {
    if (isAuthlessMode()) {
      const context = await getAuthlessContext()
      c.set('user', context.user)
      c.set('session', context.session)
      c.set('organizationId', context.organization.id)
      c.set('organization', context.organization)
      return next()
    }

    if (isDemoRequest(c)) {
      setDemoIdentity(c)
      return c.get('user') ? next() : c.json(UNAUTHORIZED_BODY, 401)
    }

    if (!auth) {
      return c.json(
        {
          error: 'Service Unavailable',
          message: 'Authentication service is not configured.',
        },
        503
      )
    }

    const session = await auth.api.getSession({ headers: c.req.raw.headers })

    if (!session) {
      return c.json(UNAUTHORIZED_BODY, 401)
    }

    const sessionWithOrg = session.session as SessionWithOrg
    c.set('user', session.user)
    c.set('session', sessionWithOrg)
    const active = await resolveActiveOrganization(
      c,
      session.user.id,
      sessionWithOrg.activeOrganizationId ?? null
    )
    c.set('organizationRefusal', active.refusal)
    c.set('organizationId', active.organizationId)
    c.set('organization', null)
    return next()
  })
}

/**
 * Simple guard middleware that checks if session was already set by sessionMiddleware.
 * More efficient than requireAuth as it doesn't make another API call.
 *
 * Use this AFTER sessionMiddleware has already run.
 */
export const requireSession = createMiddleware(async (c, next) => {
  const user = c.get('user')

  if (!user) {
    return c.json(
      {
        error: 'Unauthorized',
        message: 'You must be logged in to access this resource',
      },
      401
    )
  }

  return next()
})

/**
 * Middleware that requires an active organization.
 * Returns 403 Forbidden if user doesn't have an active organization.
 *
 * Use this AFTER sessionMiddleware has already run.
 */
export const requireOrganization = createMiddleware(async (c, next) => {
  const organizationId = c.get('organizationId')

  const refusal = c.get('organizationRefusal')
  if (refusal) return c.json(refusal, 403)

  if (!organizationId) {
    return c.json(
      {
        error: 'Forbidden',
        message: 'You must have an active organization to access this resource',
      },
      403
    )
  }

  return next()
})
