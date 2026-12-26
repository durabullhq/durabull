import { boolean, index, jsonb, pgTable, text, uniqueIndex } from 'drizzle-orm/pg-core'
import { baseColumns } from '../common'
import { organization } from '../organization/schema'

export const alertDestinationTypes = ['webhook', 'email', 'linear', 'slack', 'pagerduty'] as const
export type AlertDestinationType = (typeof alertDestinationTypes)[number]

export interface AlertEmailDestinationConfig {
  target: string
}

export interface AlertLinearDestinationConfig {
  teamId?: string
  projectId?: string
  labelIds?: string[]
  assigneeId?: string
  stateId?: string
  priority?: number
}

export const slackMentionModes = ['none', 'here', 'channel'] as const
export type SlackMentionMode = (typeof slackMentionModes)[number]

export interface AlertSlackDestinationConfig {
  channelId: string
  /** Channel name at the time it was picked, for display only. */
  channelName?: string
  /** Broadcast mention added to firing messages. */
  mention?: SlackMentionMode
  /** Slack user group ids (S…) mentioned on firing messages, e.g. an on-call group. */
  userGroupIds?: string[]
  /** Post acknowledgement and resolution updates as thread replies (default true). */
  threadUpdates?: boolean
  /** Slack workspace (team id) the channel was picked in; set by the API on save. */
  slackTeamId?: string
}

export const pagerDutyRegions = ['us', 'eu'] as const
export type PagerDutyRegion = (typeof pagerDutyRegions)[number]

export function isPagerDutyRegion(value: unknown): value is PagerDutyRegion {
  return (pagerDutyRegions as readonly unknown[]).includes(value)
}

/** The integration key is a secret and lives in `encryptedSigningSecret`. */
export interface AlertPagerDutyDestinationConfig {
  region: PagerDutyRegion
}

export type AlertDestinationConfig =
  | AlertEmailDestinationConfig
  | AlertLinearDestinationConfig
  | AlertSlackDestinationConfig
  | AlertPagerDutyDestinationConfig
  | Record<string, never>

export const alertDestination = pgTable(
  'alert_destination',
  {
    ...baseColumns,
    organizationId: text('organization_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    type: text('type').$type<AlertDestinationType>().notNull().default('webhook'),
    // Webhook destinations only; the other types keep their settings in config.
    url: text('url'),
    // Webhook signing secret or PagerDuty integration key.
    encryptedSigningSecret: text('encrypted_signing_secret'),
    config: jsonb('config').$type<AlertDestinationConfig>().notNull().default({}),
    enabled: boolean('enabled').notNull().default(true),
  },
  (table) => ({
    organizationIdx: index('alert_destination_org_idx').on(table.organizationId),
    organizationNameIdx: uniqueIndex('alert_destination_org_name_idx').on(
      table.organizationId,
      table.name
    ),
  })
)

/** @deprecated Use alertDestination — webhook destinations are now typed alert destinations. */
export const alertWebhookDestination = alertDestination
