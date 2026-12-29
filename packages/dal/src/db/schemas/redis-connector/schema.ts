import { bigint, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core'
import { timestampColumns } from '../common'
import { redisConnection } from '../redis-connection/schema'

/**
 * Token and state of a connection that is reached through the private-network connector.
 * The token itself is shown once and never stored.
 */
export const redisConnector = pgTable('redis_connector', {
  connectionId: uuid('connection_id')
    .primaryKey()
    .references(() => redisConnection.id, { onDelete: 'cascade' }),
  /** SHA-256 of the secret part. Null after the token was revoked. */
  tokenHash: text('token_hash'),
  tokenCreatedAt: timestamp('token_created_at', { withTimezone: true }),
  connectorVersion: text('connector_version'),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
  ...timestampColumns,
})

/** One row per running process that accepts connectors. */
export const connectorInstance = pgTable('connector_instance', {
  id: text('id').primaryKey(),
  /** Grows whenever a token or the access to a connector changed. */
  revision: bigint('revision', { mode: 'number' }).notNull().default(0),
  seenAt: timestamp('seen_at', { withTimezone: true }).notNull().defaultNow(),
})
