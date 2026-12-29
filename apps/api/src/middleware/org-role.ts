import { billingRepository, canOperateRole, isOwnerOrAdminRole } from '@durabull/dal'
import { isDemoAccountId } from '@durabull/utils/demo-account'
import type { Context } from 'hono'
import { createMiddleware } from 'hono/factory'
import { isMemberSuspended } from '../billing/entitlements'
import { isAuthlessMode } from '../lib/authless'

declare module 'hono' {
  interface ContextVariableMap {
    /** The caller's role lookup, shared by every check in one request. */
    orgRoleLookup: { key: string; role: Promise<string | null> } | undefined
  }
}

/**
 * A user's stored role in an organization, or null when they are not a member.
 * Always read from the membership row: a session outlives a demotion or removal.
 */
async function findOrgRole(organizationId: string, userId: string): Promise<string | null> {
  // The single local user owns everything.
  if (isAuthlessMode()) return 'owner'
  const membership = await billingRepository.findMembership(organizationId, userId)
  return membership?.role ?? null
}

/**
 * The caller's role in the active organization. Looked up at most once per
 * request, however many checks ask for it. May hold several comma-separated
 * roles, so test it with the helpers in `@durabull/utils/roles`.
 */
export function getOrgRole(c: Context): Promise<string | null> {
  const organizationId = c.get('organizationId')
  const userId = c.get('user')?.id
  if (!organizationId || !userId) return Promise.resolve(null)
  const key = `${organizationId}:${userId}`
  const cached = c.get('orgRoleLookup')
  if (cached?.key === key) return cached.role
  const role = findOrgRole(organizationId, userId)
  c.set('orgRoleLookup', { key, role })
  return role
}

/** Keeps a role that was just read, so the checks later in this request do not ask again. */
export function rememberOrgRole(c: Context, organizationId: string, userId: string, role: string) {
  c.set('orgRoleLookup', { key: `${organizationId}:${userId}`, role: Promise.resolve(role) })
}

/** Whether the caller is an owner or admin of the active organization. */
export async function isOrgAdmin(c: Context): Promise<boolean> {
  return isOwnerOrAdminRole(await getOrgRole(c))
}

/**
 * What pages show as `canManage`: whether to offer changing connections, destinations and
 * integrations. Visitors of a demo account are admins of it, but those lead out of the demo.
 */
export async function canConfigure(c: Context): Promise<boolean> {
  return !isDemoAccountId(c.get('organizationId')) && (await isOrgAdmin(c))
}

/** Whether the caller may change things in the active organization; false for viewers. */
export async function canOperate(c: Context): Promise<boolean> {
  return canOperateRole(await getOrgRole(c))
}

/**
 * The same check for a request that carries no active organization, such as an
 * OAuth callback identified by its stored state. Those skip
 * `requireOrganization`, so a seat paused by the plan is refused here.
 */
export async function isUserOrgAdmin(organizationId: string, userId: string): Promise<boolean> {
  if (!isOwnerOrAdminRole(await findOrgRole(organizationId, userId))) return false
  return isAuthlessMode() || !(await isMemberSuspended(organizationId, userId))
}

export function orgAdminRequiredBody(message: string) {
  return { error: 'Forbidden', message, code: 'org_admin_required' } as const
}

/**
 * Limits a route to the organization's owners and admins. Use it after
 * `requireOrganization` and before body validation. It guards organization
 * configuration, not day-to-day queue and alert operations.
 */
export function requireOrgAdmin(message: string) {
  return createMiddleware(async (c, next) => {
    if (!(await isOrgAdmin(c))) return c.json(orgAdminRequiredBody(message), 403)
    return next()
  })
}
