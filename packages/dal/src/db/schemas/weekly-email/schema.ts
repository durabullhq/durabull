import { index, pgTable, primaryKey, text, timestamp } from 'drizzle-orm/pg-core'
import { organization } from '../organization/schema'
import { user } from '../user/schema'

/** People who do not want the weekly summary, in any of their organizations. */
export const weeklyEmailOptOut = pgTable('weekly_email_opt_out', {
  userId: text('user_id')
    .primaryKey()
    .references(() => user.id, { onDelete: 'cascade' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

/**
 * One row per person, organization and week, written before the email is sent. Whoever inserts the
 * row sends the email, so nobody gets it twice, whatever happens to the process afterwards.
 */
export const weeklyEmailDelivery = pgTable(
  'weekly_email_delivery',
  {
    organizationId: text('organization_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    /** Monday 00:00 UTC on which the reported week began. */
    weekStart: timestamp('week_start', { withTimezone: true }).notNull(),
    /** `claimed` for good means that the process ended before it knew whether the email went out. */
    status: text('status').$type<'claimed' | 'sent' | 'failed'>().notNull().default('claimed'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({
      name: 'weekly_email_delivery_pkey',
      columns: [table.organizationId, table.userId, table.weekStart],
    }),
    index('weekly_email_delivery_user_idx').on(table.userId),
    index('weekly_email_delivery_week_start_idx').on(table.weekStart),
  ]
)
