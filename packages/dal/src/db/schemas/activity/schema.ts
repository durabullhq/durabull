import { index, integer, jsonb, pgTable, text, timestamp } from 'drizzle-orm/pg-core'
import { idColumn } from '../common'
import { organization } from '../organization/schema'

/** Changes over MCP come from `mcp_audit_event` and are listed as `mcp`; they are never stored here. */
export const activitySources = ['app', 'slack', 'system'] as const
export type ActivitySource = (typeof activitySources)[number]

export const activityOutcomes = ['success', 'refused', 'failed'] as const
export type ActivityOutcome = (typeof activityOutcomes)[number]

/** Names and numbers only. Never a value that could be a secret, a URL or job data. */
export interface ActivityDetail {
  /** Names of the settings that were changed, without their values. */
  changed?: string[]
  /** For roles, plans and on/off states, where the value is the point. */
  from?: string
  to?: string
  /** The job statuses a bulk action was run on. */
  statuses?: string[]
  /** How many items of a bulk action did not work. */
  failed?: number
  /** How many were not tried in time, or got no answer, so they may or may not have worked. */
  unfinished?: number
}

/**
 * Who did what in an organization. `actorId` and the other ids are plain text without
 * foreign keys, and names are copied, so an entry outlives what it is about.
 */
export const organizationActivity = pgTable(
  'organization_activity',
  {
    ...idColumn,
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    source: text('source').$type<ActivitySource>().notNull(),
    actorId: text('actor_id'),
    actorName: text('actor_name'),
    action: text('action').notNull(),
    outcome: text('outcome').$type<ActivityOutcome>().notNull().default('success'),
    connectionId: text('connection_id'),
    connectionName: text('connection_name'),
    queueName: text('queue_name'),
    targetId: text('target_id'),
    targetName: text('target_name'),
    count: integer('count'),
    detail: jsonb('detail').$type<ActivityDetail>(),
  },
  (table) => [index('organization_activity_org_id_idx').on(table.organizationId, table.id)]
)
