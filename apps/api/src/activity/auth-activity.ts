import { and, eq, getDb, invitation, member, user } from '@durabull/dal'
import { createMiddleware } from 'hono/factory'
import { getAuth } from '../lib/auth'
import { isAuthlessMode } from '../lib/authless'
import { RECORDED_AUTH_ACTIONS, UNRECORDED_AUTH_ACTIONS } from './catalog'
import { type ActivityInput, recordActivity } from './recorder'

interface Subject {
  targetId: string
  targetName: string
  role: string
  organizationId: string
}

const text = (value: unknown): string | null => (typeof value === 'string' && value ? value : null)

/** Who a change is about, read before it: afterwards the membership may be gone. */
async function findSubject(action: string, body: Record<string, unknown>): Promise<Subject | null> {
  const db = await getDb()
  const invitationId = text(body.invitationId)
  if (invitationId) {
    const [row] = await db.select().from(invitation).where(eq(invitation.id, invitationId)).limit(1)
    return row
      ? {
          targetId: row.id,
          targetName: row.email,
          role: row.role,
          organizationId: row.organizationId,
        }
      : null
  }
  const memberKey = text(body.memberId) ?? text(body.memberIdOrEmail)
  if (!memberKey || (action !== 'remove-member' && action !== 'update-member-role')) return null
  const organizationId = text(body.organizationId)
  const [row] = await db
    .select({
      userId: user.id,
      name: user.name,
      email: user.email,
      role: member.role,
      organizationId: member.organizationId,
    })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .where(
      memberKey.includes('@')
        ? and(
            eq(user.email, memberKey.toLowerCase()),
            organizationId ? eq(member.organizationId, organizationId) : undefined
          )
        : eq(member.id, memberKey)
    )
    .limit(1)
  return row
    ? {
        targetId: row.userId,
        targetName: row.name || row.email,
        role: row.role,
        organizationId: row.organizationId,
      }
    : null
}

/**
 * Records changes to an organization that go through Better Auth's own endpoints: invitations,
 * roles, removals and settings. Works from the request and its answer, so an endpoint added by
 * a Better Auth update is recorded too. These are rare, so the few reads here cost little.
 */
export const authActivityRecorder = createMiddleware(async (c, next) => {
  const action = c.req.path.split('/organization/')[1]?.replace(/\/+$/, '')
  if (
    isAuthlessMode() ||
    c.req.method !== 'POST' ||
    !action ||
    UNRECORDED_AUTH_ACTIONS.has(action)
  ) {
    return next()
  }

  const request = c.req.raw.clone()
  let prepared: {
    actor: { id: string; name: string | null }
    activeOrganizationId: string | null
    body: Record<string, unknown>
    subject: Subject | null
  } | null = null
  try {
    const session = await (await getAuth()).api.getSession({ headers: request.headers })
    if (session) {
      const parsed: unknown = await request.json().catch(() => null)
      const body = (parsed && typeof parsed === 'object' ? parsed : {}) as Record<string, unknown>
      const active = session.session as { activeOrganizationId?: string | null }
      const activeOrganizationId = active.activeOrganizationId ?? null
      prepared = {
        actor: { id: session.user.id, name: session.user.name },
        activeOrganizationId,
        body,
        subject: await findSubject(action, {
          ...body,
          organizationId: text(body.organizationId) ?? activeOrganizationId,
        }),
      }
    }
  } catch (error) {
    console.error('[activity] Could not prepare an organization change:', error)
  }

  await next()
  if (!prepared) return

  const { actor, activeOrganizationId, body, subject } = prepared
  const { status } = c.res
  const refused = status === 401 || status === 403
  if (!refused && status >= 400 && status < 500) return
  // Deleting the organization deletes its log as well.
  if (action === 'delete' && status < 400) return

  try {
    const answer = (await c.res
      .clone()
      .json()
      .catch(() => null)) as Record<string, unknown> | null
    // A plan limit, not a missing right.
    if (refused && answer?.requiredPlan !== undefined) return
    const organizationId =
      subject?.organizationId ??
      (action === 'create' ? text(answer?.id) : text(body.organizationId)) ??
      activeOrganizationId
    if (!organizationId) return
    // The organization in a refused or failed request is only the caller's claim, and an
    // outsider must not be able to write into somebody else's log.
    if (status >= 400 && !(await isMember(organizationId, actor.id))) return

    recordActivity({
      organizationId,
      source: 'app',
      actor,
      action: RECORDED_AUTH_ACTIONS[action] ?? 'other.changed',
      outcome: status >= 500 ? 'failed' : refused ? 'refused' : 'success',
      ...describe(action, body, subject, refused),
    })
  } catch (error) {
    console.error('[activity] Could not record an organization change:', error)
  }
})

function describe(
  action: string,
  body: Record<string, unknown>,
  subject: Subject | null,
  refused: boolean
): Pick<ActivityInput, 'targetId' | 'targetName' | 'detail'> {
  const about = { targetId: subject?.targetId, targetName: subject?.targetName }
  const role = Array.isArray(body.role) ? body.role.join(',') : text(body.role)
  switch (action) {
    case 'invite-member':
      return { targetName: text(body.email), detail: role ? { to: role } : null }
    case 'update-member-role':
      return { ...about, detail: { from: subject?.role, to: role ?? undefined } }
    case 'remove-member':
    case 'cancel-invitation':
    case 'accept-invitation':
      return { ...about, detail: subject ? { from: subject.role } : null }
    case 'update': {
      const data = body.data && typeof body.data === 'object' ? Object.keys(body.data) : []
      // The keys are the caller's text; only the settings that exist are kept.
      return {
        detail: {
          changed: data.filter((key) => ['name', 'slug', 'logo', 'metadata'].includes(key)),
        },
      }
    }
    default:
      return action in RECORDED_AUTH_ACTIONS ? about : { targetName: refused ? null : action }
  }
}

async function isMember(organizationId: string, userId: string): Promise<boolean> {
  const db = await getDb()
  const rows = await db
    .select({ id: member.id })
    .from(member)
    .where(and(eq(member.organizationId, organizationId), eq(member.userId, userId)))
    .limit(1)
  return rows.length > 0
}
