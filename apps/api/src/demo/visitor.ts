import type { Context } from 'hono'
import { rememberOrgRole } from '../middleware/org-role'
import type { DemoVisit } from './accounts'
import { isDemoHostname } from './registry'
import { DEMO_VISITOR_NAME } from './seed-names'

declare module 'hono' {
  interface ContextVariableMap {
    /** Set by the gate on the demo hostname, and nowhere else. */
    demoVisit: DemoVisit | undefined
  }
}

export function requestHostname(c: Context): string {
  return new URL(c.req.url).hostname
}

/** Whether this request came in on the demo hostname, where no session of a customer counts. */
export function isDemoRequest(c: Context): boolean {
  return isDemoHostname(requestHostname(c))
}

/** What the session check does for customers. Without a visit the caller is nobody. */
export function setDemoIdentity(c: Context): void {
  const visit = c.get('demoVisit')
  if (!visit) {
    c.set('user', null)
    c.set('session', null)
    c.set('organizationId', null)
    c.set('organization', null)
    return
  }
  const { user, session } = demoSession(visit)
  c.set('user', user)
  c.set('session', session)
  c.set('organizationId', visit.organization.id)
  c.set('organization', visit.organization)
  rememberOrgRole(c, visit.organization.id, visit.userId, 'admin')
}

/** Shaped like the session of a customer, without anything that could be used as one. */
export function demoSession(visit: DemoVisit) {
  const startedAt = new Date(visit.startedAt)
  return {
    user: {
      id: visit.userId,
      name: DEMO_VISITOR_NAME,
      email: `visitor@${visit.organization.slug}.invalid`,
      emailVerified: true,
      image: null,
      createdAt: startedAt,
      updatedAt: startedAt,
    },
    session: {
      id: `demo-${visit.id}`,
      userId: visit.userId,
      token: 'demo',
      expiresAt: new Date(visit.endsAt),
      ipAddress: null,
      userAgent: null,
      createdAt: startedAt,
      updatedAt: startedAt,
      activeOrganizationId: visit.organization.id,
    },
  }
}
