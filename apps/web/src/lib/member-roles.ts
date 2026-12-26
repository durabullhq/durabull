import type { MemberRole } from '@/hooks/use-organization'

export interface MemberRoleInfo {
  value: MemberRole
  label: string
  description: string
}

/** The organization roles, widest first, worded the same wherever a role is chosen or shown. */
export const MEMBER_ROLE_INFO: readonly MemberRoleInfo[] = [
  {
    value: 'owner',
    label: 'Owner',
    description: 'Full access, including billing and deleting the organization',
  },
  {
    value: 'admin',
    label: 'Admin',
    description: 'Everything a member can do, plus people, connections and integrations',
  },
  {
    value: 'member',
    label: 'Member',
    description: 'Can view and operate queues: retry, remove and add jobs, pause, edit alert rules',
  },
  {
    value: 'viewer',
    label: 'Viewer',
    description: 'Can look at everything a member sees, but not change anything',
  },
]

/** Roles that can be given to someone. Ownership is not handed out from a list. */
export const ASSIGNABLE_ROLES = MEMBER_ROLE_INFO.filter((role) => role.value !== 'owner')

export function memberRoleInfo(role: string): MemberRoleInfo {
  return MEMBER_ROLE_INFO.find((info) => info.value === role) ?? MEMBER_ROLE_INFO[2]
}
