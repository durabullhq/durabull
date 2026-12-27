import type { organizationActivity } from './schema'

export type OrganizationActivity = typeof organizationActivity.$inferSelect
export type NewOrganizationActivity = typeof organizationActivity.$inferInsert
