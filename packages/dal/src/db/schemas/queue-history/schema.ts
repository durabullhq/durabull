import {
  bigint,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core'
import { redisConnection } from '../redis-connection/schema'

/**
 * Queue depth and throughput over time: one row per connection and sample, whatever the number of
 * queues. `queues` maps a short hash of the queue name to a compact comma-separated entry (see
 * `encodeQueueHistoryEntry`); queues without any jobs or activity are left out.
 *
 * Five-minute rows are kept for about a day. Hourly rows are built from them inside the database
 * and are kept for the plan's history window. The other columns are totals over all queues, so
 * the connection overview never has to unpack `queues`.
 */
export const queueHistory = pgTable(
  'queue_history',
  {
    connectionId: uuid('connection_id')
      .notNull()
      .references(() => redisConnection.id, { onDelete: 'cascade' }),
    resolutionMinutes: smallint('resolution_minutes').notNull(),
    capturedAt: timestamp('captured_at', { withTimezone: true }).notNull(),
    sampleCount: smallint('sample_count').notNull().default(1),
    /** Which Redis and prefix it came from, see `queueHistorySource`. */
    source: text('source').notNull(),
    /** Time between samples whose counters could be compared. */
    countedSeconds: integer('counted_seconds').notNull().default(0),
    queueCount: integer('queue_count').notNull(),
    sampledQueues: integer('sampled_queues').notNull(),
    /** Set when not every queue was read: the last one, in byte order of the names. */
    sampledThrough: text('sampled_through'),
    waiting: bigint('waiting', { mode: 'number' }).notNull(),
    delayed: bigint('delayed', { mode: 'number' }).notNull(),
    active: bigint('active', { mode: 'number' }).notNull(),
    failed: bigint('failed', { mode: 'number' }).notNull(),
    oldestWaitingSeconds: bigint('oldest_waiting_seconds', { mode: 'number' }),
    /** Jobs added, completed and failed since the sample before; null when unknown for all. */
    added: bigint('added', { mode: 'number' }),
    completed: bigint('completed', { mode: 'number' }),
    failures: bigint('failures', { mode: 'number' }),
    /** Time in which each count was known. Rates divide by it, so a gap does not dilute them. */
    addedSeconds: integer('added_seconds').notNull().default(0),
    completedSeconds: integer('completed_seconds').notNull().default(0),
    failuresSeconds: integer('failures_seconds').notNull().default(0),
    addedUnknownQueues: integer('added_unknown_queues').notNull().default(0),
    completedUnknownQueues: integer('completed_unknown_queues').notNull().default(0),
    failuresUnknownQueues: integer('failures_unknown_queues').notNull().default(0),
    queues: jsonb('queues').$type<Record<string, string>>().notNull(),
  },
  (table) => [
    primaryKey({
      name: 'queue_history_pkey',
      columns: [table.connectionId, table.resolutionMinutes, table.capturedAt],
    }),
    index('queue_history_resolution_captured_at_idx').on(table.resolutionMinutes, table.capturedAt),
  ]
)
