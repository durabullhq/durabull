import { adminAc, defaultAc, memberAc, ownerAc } from 'better-auth/plugins/organization/access'

/**
 * What each role may do through Better Auth's own organization endpoints
 * (people, invitations, the organization itself). Members and viewers may
 * change none of it. They differ only in the API, see `canOperateRole`.
 */
export const organizationAccess = {
  roles: {
    owner: ownerAc,
    admin: adminAc,
    member: memberAc,
    viewer: defaultAc.newRole({ ...memberAc.statements }),
  },
}
