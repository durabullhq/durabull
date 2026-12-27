/**
 * Organization member roles as Better Auth stores them. A member can hold
 * several roles, stored as one comma-separated string ("owner,admin"), so
 * permission checks must look for a role inside the list, never compare the
 * whole string.
 */
export const MEMBER_ROLE_NAMES = ['owner', 'admin', 'member', 'viewer'] as const
export type MemberRoleName = (typeof MEMBER_ROLE_NAMES)[number]

/** Whether a stored member role includes `wanted`. */
export function hasMemberRole(role: string | null | undefined, wanted: MemberRoleName): boolean {
  if (!role) return false
  return role.split(',').some((part) => part.trim() === wanted)
}

/** The member owns the organization (billing, deletion, ownership transfer). */
export function isOwnerRole(role: string | null | undefined): boolean {
  return hasMemberRole(role, 'owner')
}

/** The member may manage the organization's resources: owners and admins. */
export function isOwnerOrAdminRole(role: string | null | undefined): boolean {
  return hasMemberRole(role, 'owner') || hasMemberRole(role, 'admin')
}

/**
 * The member may change things: retry jobs, pause queues, edit alert rules.
 * Everyone but a viewer. A role this version does not know may only read, and
 * `viewer` next to `member` stays read-only, so neither can widen access.
 */
export function canOperateRole(role: string | null | undefined): boolean {
  if (isOwnerOrAdminRole(role)) return true
  return hasMemberRole(role, 'member') && !hasMemberRole(role, 'viewer')
}
