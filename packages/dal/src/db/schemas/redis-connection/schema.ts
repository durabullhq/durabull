import { boolean, pgTable, text, timestamp } from 'drizzle-orm/pg-core'
import { baseColumns } from '../common'
import { organization } from '../organization/schema'

/**
 * Environment values for Redis connections
 */
export const connectionEnvironments = ['development', 'staging', 'production'] as const

export type ConnectionEnvironment = (typeof connectionEnvironments)[number]

/**
 * Redis connection table - stores Redis connection configurations
 * Connections are scoped to an organization
 */
export const redisConnection = pgTable('redis_connection', {
  ...baseColumns,
  name: text('name').notNull(),
  url: text('url').notNull(),
  isDefault: boolean('is_default').notNull().default(false),
  environment: text('environment').$type<ConnectionEnvironment>().default('development'),
  prefix: text('prefix').notNull().default('bull'),
  allowSelfSignedCerts: boolean('allow_self_signed_certs').notNull().default(false),
  // Disabled connections stop background polling, alert evaluation and
  // operational access, and do not count toward the plan's connection limit.
  enabled: boolean('enabled').notNull().default(true),
  // Set while the background poll cannot reach this Redis; the first answer clears them. Written by
  // connectionOutageRepository.
  unreachableSince: timestamp('unreachable_since', { withTimezone: true }),
  unreachableCheckedAt: timestamp('unreachable_checked_at', { withTimezone: true }),
  // Owners and admins were told, which starts the time until the suspension.
  unreachableWarnedAt: timestamp('unreachable_warned_at', { withTimezone: true }),
  // Down for too long: treated like a disabled connection until somebody reconnects it. Not the
  // plan's suspension, which is in billing_resource_suspension.
  unreachableSuspendedAt: timestamp('unreachable_suspended_at', { withTimezone: true }),
  // Organization that owns this connection
  organizationId: text('organization_id')
    .notNull()
    .references(() => organization.id, { onDelete: 'cascade' }),
})
