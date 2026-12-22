import { bigint, pgTable, text, timestamp } from 'drizzle-orm/pg-core'
import { timestampColumns } from '../common'

/**
 * Which process runs the background jobs, and until when. Every takeover raises `epoch`, so
 * work can prove in the same statement that it still belongs to the current owner.
 */
export const backgroundLease = pgTable('background_lease', {
  name: text('name').primaryKey(),
  holder: text('holder').notNull(),
  epoch: bigint('epoch', { mode: 'number' }).notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  ...timestampColumns,
})
