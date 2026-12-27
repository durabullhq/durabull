import { and, eq, getDb, invitation, member, user } from '@durabull/dal'
import { createMiddleware } from 'hono/factory'
import { getAuth } from '../lib/auth'
import { isAuthlessMode } from '../lib/authless'
import { RECORDED_AUTH_ACTIONS, UNRECORDED_AUTH_ACTIONS } from './catalog'
import { type ActivityInput, logActivityError, noteLostActivity, recordActivity } from './recorder'

type Fields = Record<string, unknown>
type Change = Pick<ActivityInput, 'organizationId' | 'targetId' | 'targetName' | 'detail'>

interface Membership {
  id: string
  organizationId: string
  userId: string
  name: string
  role: string
}

const text = (value: unknown): string | null => (typeof value === 'string' && value ? value : null)
const fields = (value: unknown): Fields =>
  value && typeof value === 'object' ? (value as Fields) : {}

/** What Better Auth reads as JSON. It parses anything else in its own way, or refuses it. */
const JSON_TYPE = /^application\/([a-z0-9.+-]*\+)?json/i

const INVITATION_ACTIONS = new Set(['accept-invitation', 'reject-invitation', 'cancel-invitation'])

/** The membership a request names, read before the change. Only a claim until it is confirmed. */
async function findMembership(
  action: string,
  body: Fields,
  organizationId: string | null
): Promise<Membership | null> {
  // The field Better Auth uses for this action. It ignores the other one.
  const key =
    action === 'update-member-role'
      ? text(body.memberId)
      : action === 'remove-member'
        ? text(body.memberIdOrEmail)
        : null
  if (!key) return null
  const isEmail = action === 'remove-member' && key.includes('@')
  if (isEmail && !organizationId) return null
  const db = await getDb()
  const [row] = await db
    .select({
      id: member.id,
      organizationId: member.organizationId,
      userId: user.id,
      name: user.name,
      email: user.email,
      role: member.role,
    })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .where(
      isEmail
        ? and(eq(member.organizationId, organizationId ?? ''), eq(user.email, key.toLowerCase()))
        : eq(member.id, key)
    )
    .limit(1)
  return row ? { ...row, name: row.name || row.email } : null
}

/** The person's name, or null: an entry with only an id is better than none. */
async function findUserName(userId: string): Promise<string | null> {
  try {
    const db = await getDb()
    const [row] = await db
      .select({ name: user.name, email: user.email })
      .from(user)
      .where(eq(user.id, userId))
      .limit(1)
    return row ? row.name || row.email : null
  } catch (error) {
    logActivityError('Could not look up a name', error)
    return null
  }
}

/** The keys are the caller's text; only the settings that exist are kept. */
function changedSettings(body: Fields): ActivityInput['detail'] {
  const known = ['name', 'slug', 'logo', 'metadata']
  return { changed: known.filter((key) => Object.hasOwn(fields(body.data), key)) }
}

/**
 * What a successful answer says was changed, or null if it names nothing: Better Auth also
 * answers 200 with `null` when it did nothing. The organization, the person and the role come
 * from the answer only, because the request can claim anything. It adds just two things the
 * answer never has: the names of changed settings, and the role before, if the answer confirms
 * that it is about the same membership.
 *
 *   create, update                     answer.id
 *   invite-member, cancel-invitation   answer.{organizationId, id, email, role}
 *   accept-, reject-invitation         answer.invitation.{organizationId, id, email, role}
 *   update-member-role                 answer.{organizationId, userId, role}
 *   remove-member                      answer.member.{organizationId, userId, role}
 *   leave                              answer.organizationId (the person is the caller)
 *   anything newer                     the organization of the answer, its member or invitation
 */
async function changeOfAnswer(
  action: string,
  answer: Fields,
  body: Fields,
  before: Membership | null
): Promise<Change | null> {
  const about = async (row: Fields, detail?: ActivityInput['detail']): Promise<Change | null> => {
    const organizationId = text(row.organizationId)
    if (!organizationId) return null
    if (text(row.email)) {
      return { organizationId, targetId: text(row.id), targetName: text(row.email), detail }
    }
    const userId = text(row.userId)
    if (!userId) return null
    return { organizationId, targetId: userId, targetName: await findUserName(userId), detail }
  }
  const role = (row: Fields) => text(row.role) ?? undefined

  switch (action) {
    case 'create':
    case 'update': {
      const organizationId = text(answer.id)
      if (!organizationId) return null
      return { organizationId, detail: action === 'update' ? changedSettings(body) : null }
    }
    case 'invite-member':
      return about(answer, { to: role(answer) })
    case 'cancel-invitation':
      return about(answer, { from: role(answer) })
    case 'accept-invitation':
    case 'reject-invitation': {
      const row = fields(answer.invitation)
      return about(row, action === 'accept-invitation' ? { from: role(row) } : null)
    }
    case 'update-member-role': {
      const from = before && before.id === answer.id ? before.role : undefined
      return about(answer, { from, to: role(answer) })
    }
    case 'remove-member': {
      const row = fields(answer.member)
      return about(row, { from: role(row) })
    }
    case 'leave': {
      const organizationId = text(answer.organizationId)
      return organizationId ? { organizationId } : null
    }
    default: {
      const organizationId =
        text(answer.organizationId) ??
        text(fields(answer.member).organizationId) ??
        text(fields(answer.invitation).organizationId)
      return organizationId ? { organizationId, targetName: action } : null
    }
  }
}

/** Roles a request asks for. A list may repeat one, or be as long as a request can be. */
function requestedRoles(value: unknown): string | undefined {
  const roles = Array.isArray(value) ? value.filter((role) => typeof role === 'string') : [value]
  const all = roles.flatMap((role) => text(role)?.split(',') ?? []).map((role) => role.trim())
  return [...new Set(all)].slice(0, 10).join(',') || undefined
}

/**
 * What a refused or failed request tried. It is only the caller's claim, so it names nobody and
 * nothing from outside the organization, and the caller must be a member there in the database:
 * an outsider must not be able to write into somebody else's log.
 */
async function claimedChange(
  action: string,
  body: Fields,
  organizationId: string | null,
  userId: string,
  before: Membership | null
): Promise<Change | null> {
  const db = await getDb()
  if (INVITATION_ACTIONS.has(action)) {
    const id = text(body.invitationId)
    if (!id) return null
    const [row] = await db.select().from(invitation).where(eq(invitation.id, id)).limit(1)
    if (!row || !(await isMember(row.organizationId, userId))) return null
    return {
      organizationId: row.organizationId,
      targetId: row.id,
      targetName: row.email,
      detail: { from: row.role },
    }
  }
  if (action === 'create' || !organizationId || !(await isMember(organizationId, userId))) {
    return null
  }
  const subject = before?.organizationId === organizationId ? before : null
  const about = { organizationId, targetId: subject?.userId, targetName: subject?.name }
  switch (action) {
    case 'invite-member':
      return {
        organizationId,
        targetName: text(body.email),
        detail: { to: requestedRoles(body.role) },
      }
    case 'update-member-role':
      return { ...about, detail: { from: subject?.role, to: requestedRoles(body.role) } }
    case 'remove-member':
      return { ...about, detail: { from: subject?.role } }
    case 'update':
      return { organizationId, detail: changedSettings(body) }
    default:
      return { organizationId }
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

async function readAnswer(response: Response): Promise<Fields> {
  return fields(
    await response
      .clone()
      .json()
      .catch(() => null)
  )
}

/** Only an organization that the answer names: the request can claim any. */
async function noteUnpreparedChange(response: Response, action: string): Promise<void> {
  const change = await changeOfAnswer(action, await readAnswer(response), {}, null)
  if (change) noteLostActivity(change.organizationId)
}

/**
 * Records changes to an organization that go through Better Auth's own endpoints: invitations,
 * roles, removals and settings. Works from the answer, so an endpoint added by a Better Auth
 * update is recorded too. These are rare, so the few reads here cost little. Needs
 * `uncachedOrganizationSession` before it, so that it sees the session Better Auth uses.
 */
export const authActivityRecorder = createMiddleware(async (c, next) => {
  // Read like Better Auth does: a raw request can carry a fragment, which `c.req.path` keeps.
  const { pathname } = new URL(c.req.url)
  const action = pathname.split('/organization/')[1]?.replace(/\/+$/, '')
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
    body: Fields
    /** By Better Auth's own rule, or null if the request is not JSON. */
    claimedOrganizationId: string | null
    before: Membership | null
  } | null = null
  try {
    const session = await (await getAuth()).api.getSession({ headers: request.headers })
    if (session) {
      const isJson = JSON_TYPE.test(request.headers.get('content-type') ?? '')
      const body = isJson ? fields(await request.json().catch(() => null)) : {}
      const active = session.session as { activeOrganizationId?: string | null }
      const claimedOrganizationId = isJson
        ? (text(body.organizationId) ?? active.activeOrganizationId ?? null)
        : null
      prepared = {
        actor: { id: session.user.id, name: session.user.name },
        body,
        claimedOrganizationId,
        before: await findMembership(action, body, claimedOrganizationId).catch((error) => {
          logActivityError('Could not look up a member', error)
          return null
        }),
      }
    }
  } catch (error) {
    logActivityError('Could not prepare an organization change', error)
  }

  await next()
  if (!prepared) {
    // Who did it is unknown. Without a session Better Auth refuses, so a success means that only
    // the look at it above failed, and the log has to say that an entry is missing.
    if (c.res.status < 400 && action !== 'delete') await noteUnpreparedChange(c.res, action)
    return
  }

  const { actor, body, claimedOrganizationId, before } = prepared
  const { status } = c.res
  const refused = status === 401 || status === 403
  if (!refused && status >= 400 && status < 500) return
  // Deleting the organization deletes its log as well.
  if (action === 'delete' && status < 400) return

  try {
    const answer = await readAnswer(c.res)
    // A plan limit, not a missing right.
    if (refused && answer.requiredPlan !== undefined) return
    const change =
      status < 400
        ? await changeOfAnswer(action, answer, body, before)
        : await claimedChange(action, body, claimedOrganizationId, actor.id, before)
    if (!change) return
    recordActivity({
      ...change,
      source: 'app',
      actor,
      action: Object.hasOwn(RECORDED_AUTH_ACTIONS, action)
        ? RECORDED_AUTH_ACTIONS[action]
        : 'other.changed',
      outcome: status >= 500 ? 'failed' : refused ? 'refused' : 'success',
    })
  } catch (error) {
    logActivityError('Could not record an organization change', error)
  }
})
