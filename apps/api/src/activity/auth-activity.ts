import { and, eq, getDb, invitation, member, user } from '@durabull/dal'
import { createMiddleware } from 'hono/factory'
import { getAuth } from '../lib/auth'
import { isAuthlessMode } from '../lib/authless'
import { RECORDED_AUTH_ACTIONS, UNRECORDED_AUTH_ACTIONS } from './catalog'
import { type ActivityInput, logActivityError, recordActivity } from './recorder'

interface Subject {
  targetId: string
  targetName: string
  role: string
  organizationId: string
}

type Fields = Record<string, unknown>

const text = (value: unknown): string | null => (typeof value === 'string' && value ? value : null)
const fields = (value: unknown): Fields =>
  value && typeof value === 'object' ? (value as Fields) : {}

/** What Better Auth reads as JSON. It parses anything else in its own way, or refuses it. */
const JSON_TYPE = /^application\/([a-z0-9.+-]*\+)?json/i

const INVITATION_ACTIONS = new Set(['accept-invitation', 'reject-invitation', 'cancel-invitation'])

/**
 * Who a change is about, read before it: afterwards the membership may be gone. Looks only at
 * the field Better Auth uses for this action. It ignores any other, so a caller could put
 * somebody or something from elsewhere there. A member of another organization is nobody here.
 */
async function findSubject(
  action: string,
  body: Fields,
  organizationId: string | null
): Promise<Subject | null> {
  const db = await getDb()
  if (INVITATION_ACTIONS.has(action)) {
    const invitationId = text(body.invitationId)
    if (!invitationId) return null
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
  const memberKey =
    action === 'update-member-role'
      ? text(body.memberId)
      : action === 'remove-member'
        ? text(body.memberIdOrEmail)
        : null
  if (!memberKey || !organizationId) return null
  const isEmail = action === 'remove-member' && memberKey.includes('@')
  const [row] = await db
    .select({ userId: user.id, name: user.name, email: user.email, role: member.role })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .where(
      and(
        eq(member.organizationId, organizationId),
        isEmail ? eq(user.email, memberKey.toLowerCase()) : eq(member.id, memberKey)
      )
    )
    .limit(1)
  return row
    ? {
        targetId: row.userId,
        targetName: row.name || row.email,
        role: row.role,
        organizationId,
      }
    : null
}

/** The organization a successful answer is about: the organization, a member or an invitation. */
function organizationOfAnswer(action: string, answer: Fields): string | null {
  if (action === 'create' || action === 'update') return text(answer.id)
  return (
    text(answer.organizationId) ??
    text(fields(answer.member).organizationId) ??
    text(fields(answer.invitation).organizationId)
  )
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
    /** The organization the request names, by Better Auth's own rule. Not yet proven. */
    claimedOrganizationId: string | null
    body: Fields
    subject: Subject | null
  } | null = null
  try {
    const session = await (await getAuth()).api.getSession({ headers: request.headers })
    if (session) {
      const isJson = JSON_TYPE.test(request.headers.get('content-type') ?? '')
      const body = isJson ? fields(await request.json().catch(() => null)) : {}
      const active = session.session as { activeOrganizationId?: string | null }
      const isInvitation = INVITATION_ACTIONS.has(action)
      const named = isJson
        ? (text(body.organizationId) ?? active.activeOrganizationId ?? null)
        : null
      const subject = await findSubject(action, body, named)
      prepared = {
        actor: { id: session.user.id, name: session.user.name },
        claimedOrganizationId: isInvitation ? (subject?.organizationId ?? null) : named,
        body,
        subject,
      }
    }
  } catch (error) {
    logActivityError('Could not prepare an organization change', error)
  }

  await next()
  if (!prepared) return

  const { actor, claimedOrganizationId, body, subject } = prepared
  const { status } = c.res
  const refused = status === 401 || status === 403
  if (!refused && status >= 400 && status < 500) return
  // Deleting the organization deletes its log as well.
  if (action === 'delete' && status < 400) return

  try {
    const answer = fields(
      await c.res
        .clone()
        .json()
        .catch(() => null)
    )
    // A plan limit, not a missing right.
    if (refused && answer.requiredPlan !== undefined) return
    const organizationId =
      (status < 400 ? organizationOfAnswer(action, answer) : null) ??
      (action === 'create' ? null : claimedOrganizationId)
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
    logActivityError('Could not record an organization change', error)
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
