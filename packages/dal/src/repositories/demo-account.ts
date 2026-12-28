import { DEMO_ID_PATTERN, isDemoAccountId } from '@durabull/utils/demo-account'
import { and, eq, inArray, like, lt, sql } from 'drizzle-orm'
import { getDb } from '../db/client'
import { encryptRedisUrl } from '../db/redis-url-encryption'
import { organizationActivity } from '../db/schemas/activity/schema'
import type { NewOrganizationActivity } from '../db/schemas/activity/types'
import { alertDelivery } from '../db/schemas/alert-delivery/schema'
import type { NewAlertDelivery } from '../db/schemas/alert-delivery/types'
import { alertDestination } from '../db/schemas/alert-destination/schema'
import type { NewAlertDestination } from '../db/schemas/alert-destination/types'
import { alertEvent } from '../db/schemas/alert-event/schema'
import type { NewAlertEvent } from '../db/schemas/alert-event/types'
import { alertRule } from '../db/schemas/alert-rule/schema'
import { mcpAuditEvent, mcpServiceAccount } from '../db/schemas/mcp-policy/schema'
import { oauthApplication } from '../db/schemas/oauth-mcp/schema'
import { member, organization } from '../db/schemas/organization/schema'
import { queueHistory } from '../db/schemas/queue-history/schema'
import { redisConnection } from '../db/schemas/redis-connection/schema'
import { redisDiscoveredQueue } from '../db/schemas/redis-discovered-queue/schema'
import { redisHealthSample } from '../db/schemas/redis-health-sample/schema'
import { user } from '../db/schemas/user/schema'

export interface DemoAccountRows {
  organization: typeof organization.$inferInsert
  /** The first one is the visitor. */
  users: (typeof user.$inferInsert)[]
  members: (typeof member.$inferInsert)[]
  connection: typeof redisConnection.$inferInsert
  queues: (typeof redisDiscoveredQueue.$inferInsert)[]
  destinations: NewAlertDestination[]
  rules: (Omit<typeof alertRule.$inferInsert, 'config'> & { config: object })[]
  events: NewAlertEvent[]
  deliveries: NewAlertDelivery[]
  activity: NewOrganizationActivity[]
  queueHistory: (typeof queueHistory.$inferInsert)[]
  redisHealth: (typeof redisHealthSample.$inferInsert)[]
}

/**
 * The rows of demo accounts (docs/adr/0004). Every method touches only organizations and users
 * whose id is reserved for them, so none of it can reach a customer.
 */
export const demoAccountRepository = {
  async create(rows: DemoAccountRows): Promise<void> {
    const ids = [rows.organization.id, ...rows.users.map(({ id }) => id)]
    if (!ids.every(isDemoAccountId)) throw new Error('Not the id of a demo account')

    const db = await getDb()
    await db.transaction(async (tx) => {
      await tx.insert(organization).values(rows.organization)
      await tx.insert(user).values(rows.users)
      await tx.insert(member).values(rows.members)
      await tx
        .insert(redisConnection)
        .values({ ...rows.connection, url: encryptRedisUrl(rows.connection.url) })
      await tx.insert(redisDiscoveredQueue).values(rows.queues)
      await tx.insert(alertDestination).values(rows.destinations)
      await tx.insert(alertRule).values(rows.rules)
      await tx.insert(alertEvent).values(rows.events)
      await tx.insert(alertDelivery).values(rows.deliveries)
      await tx.insert(organizationActivity).values(rows.activity)
      await tx.insert(queueHistory).values(rows.queueHistory)
      await tx.insert(redisHealthSample).values(rows.redisHealth)
    })
  },

  /** Removes an account with everything it left behind. Without an id: all that began before then. */
  async remove(target: { organizationId: string } | { createdBefore: Date }): Promise<number> {
    const db = await getDb()
    return db.transaction(async (tx) => {
      const rows = await tx
        .select({ id: organization.id })
        .from(organization)
        .where(
          and(
            like(organization.id, DEMO_ID_PATTERN),
            'organizationId' in target
              ? eq(organization.id, target.organizationId)
              : lt(organization.createdAt, target.createdBefore)
          )
        )
      const ids = rows.map(({ id }) => id)
      if (ids.length === 0) return 0

      // These two do not go with the organization.
      await tx.delete(mcpAuditEvent).where(inArray(mcpAuditEvent.organizationId, ids))
      await tx.delete(oauthApplication).where(
        inArray(
          oauthApplication.clientId,
          tx
            .select({ clientId: sql<string>`${mcpServiceAccount.oauthClientId}` })
            .from(mcpServiceAccount)
            .where(inArray(mcpServiceAccount.organizationId, ids))
        )
      )
      await tx
        .delete(user)
        .where(
          and(
            like(user.id, DEMO_ID_PATTERN),
            inArray(
              user.id,
              tx
                .select({ id: member.userId })
                .from(member)
                .where(inArray(member.organizationId, ids))
            )
          )
        )
      await tx.delete(organization).where(inArray(organization.id, ids))
      return ids.length
    })
  },
}

/** For queries about customers, such as statistics and e-mails. */
export const isNotDemoOrganization = sql`${organization.id} not like ${DEMO_ID_PATTERN}`
