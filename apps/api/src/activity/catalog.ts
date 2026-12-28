import type { ActivityOutcome } from '@durabull/dal'

/** Actions a person repeats for many jobs or incidents, and attempts that were refused. */
export const ROUTINE_ENTRIES_PER_HOUR = 200
/** Settings that can be changed back. Far above what a person does, so only a script gets here. */
export const FREQUENT_ENTRIES_PER_HOUR = 2_000

/**
 * Everything the activity log can contain. The part before the dot is the category that people
 * filter by. `perHour` is for frequent actions that destroy nothing: that many are listed one by
 * one per person and hour, and further ones are only counted. Everything else is always listed:
 * deletions, purges, the team, secrets, connections and billing.
 */
export const ACTIVITY_ACTIONS = {
  'connection.created': { label: 'Added connection' },
  'connection.updated': { label: 'Changed connection' },
  'connection.deleted': { label: 'Deleted connection' },
  /** By Durabull itself, after its Redis was gone for too long. */
  'connection.suspended': { label: 'Suspended unreachable connection' },
  'connection.reconnected': { label: 'Reconnected connection' },
  'connection.connector_token_created': { label: 'Created new connector token' },
  'connection.connector_token_revoked': { label: 'Revoked connector token' },
  'connection.url_viewed': { label: 'Opened connection with its Redis URL' },
  'redis_key.deleted': { label: 'Deleted Redis key' },

  'queue.paused': { label: 'Paused queue', perHour: FREQUENT_ENTRIES_PER_HOUR },
  'queue.resumed': { label: 'Resumed queue', perHour: FREQUENT_ENTRIES_PER_HOUR },
  'queue.flow_controls_updated': {
    label: 'Changed flow controls',
    perHour: FREQUENT_ENTRIES_PER_HOUR,
  },
  'queue.rate_limit_cleared': {
    label: 'Cleared rate limit window',
    perHour: FREQUENT_ENTRIES_PER_HOUR,
  },
  'queue.cleaned': { label: 'Cleaned jobs from queue' },
  'queue.purged': { label: 'Purged queue' },
  'queue.obliterated': { label: 'Deleted queue with all its jobs' },
  'queue.deleted': { label: 'Deleted empty queue' },

  'job.added': { label: 'Added job', perHour: ROUTINE_ENTRIES_PER_HOUR },
  'job.retried': { label: 'Retried jobs', perHour: ROUTINE_ENTRIES_PER_HOUR },
  'job.promoted': { label: 'Ran delayed jobs now', perHour: ROUTINE_ENTRIES_PER_HOUR },
  'job.data_updated': { label: 'Changed job data', perHour: FREQUENT_ENTRIES_PER_HOUR },
  'job.removed': { label: 'Removed jobs' },
  'job.logs_cleared': { label: 'Cleared job logs' },
  'job.stacktraces_cleared': { label: 'Cleared job stack traces' },

  'scheduler.created': { label: 'Created scheduler', perHour: FREQUENT_ENTRIES_PER_HOUR },
  'scheduler.updated': { label: 'Changed scheduler', perHour: FREQUENT_ENTRIES_PER_HOUR },
  'scheduler.deleted': { label: 'Deleted scheduler' },

  'alert.rule_created': { label: 'Created alert rule', perHour: FREQUENT_ENTRIES_PER_HOUR },
  'alert.rule_updated': { label: 'Changed alert rule', perHour: FREQUENT_ENTRIES_PER_HOUR },
  'alert.rule_deleted': { label: 'Deleted alert rule' },
  'alert.rule_snoozed': { label: 'Snoozed alert rule', perHour: FREQUENT_ENTRIES_PER_HOUR },
  'alert.rule_unsnoozed': { label: 'Ended alert rule snooze', perHour: FREQUENT_ENTRIES_PER_HOUR },
  'alert.destination_created': { label: 'Added alert destination' },
  'alert.destination_updated': { label: 'Changed alert destination' },
  'alert.destination_deleted': { label: 'Deleted alert destination' },
  'alert.incident_acknowledged': {
    label: 'Acknowledged incident',
    perHour: ROUTINE_ENTRIES_PER_HOUR,
  },
  'alert.incident_unacknowledged': {
    label: 'Removed acknowledgement',
    perHour: ROUTINE_ENTRIES_PER_HOUR,
  },
  'alert.incident_resolved': { label: 'Resolved incidents', perHour: ROUTINE_ENTRIES_PER_HOUR },
  'alert.delivery_retried': { label: 'Sent alert again', perHour: ROUTINE_ENTRIES_PER_HOUR },

  'integration.linear_connected': { label: 'Connected Linear' },
  'integration.linear_updated': { label: 'Changed Linear settings' },
  'integration.linear_disconnected': { label: 'Disconnected Linear' },
  'integration.slack_connected': { label: 'Connected Slack' },
  'integration.slack_updated': { label: 'Changed Slack settings' },
  'integration.slack_disconnected': { label: 'Disconnected Slack' },

  'service_account.created': { label: 'Created service account and token' },
  'service_account.token_rotated': { label: 'Replaced service account token' },
  'service_account.updated': { label: 'Changed service account' },
  'service_account.deleted': { label: 'Deleted service account' },

  'team.member_invited': { label: 'Invited' },
  'team.invitation_cancelled': { label: 'Cancelled invitation' },
  'team.invitation_accepted': { label: 'Joined the organization' },
  'team.invitation_declined': { label: 'Declined invitation' },
  'team.role_changed': { label: 'Changed role' },
  'team.member_removed': { label: 'Removed member' },
  'team.member_left': { label: 'Left the organization' },
  'team.organization_created': { label: 'Created organization' },
  'team.organization_updated': { label: 'Changed organization settings' },
  'team.organization_deleted': { label: 'Deleted organization' },

  'billing.checkout_started': { label: 'Started checkout' },
  'billing.checkout_cancelled': { label: 'Cancelled checkout' },
  'billing.portal_opened': { label: 'Opened Stripe billing' },
  'billing.allocation_changed': { label: 'Chose what stays enabled' },
  'billing.plan_changed': { label: 'Plan changed' },
  'billing.resources_paused': { label: 'Paused items above the plan limit' },

  'activity.exported': { label: 'Exported the activity log' },
  'activity.limited': { label: 'More actions, counted but not listed one by one' },
  'activity.lost': { label: 'Actions that could not be recorded' },
  /** What a changing route without an entry below is recorded as. */
  'other.changed': { label: 'Made a change' },
} as const satisfies Record<string, { label: string; perHour?: number }>

export type ActivityAction = keyof typeof ACTIVITY_ACTIONS

export const ACTIVITY_CATEGORIES = {
  queue: { label: 'Queues', prefixes: ['queue.'] },
  job: { label: 'Jobs', prefixes: ['job.'] },
  scheduler: { label: 'Schedulers', prefixes: ['scheduler.'] },
  connection: { label: 'Connections and Redis keys', prefixes: ['connection.', 'redis_key.'] },
  alert: { label: 'Alerts', prefixes: ['alert.'] },
  team: { label: 'Team and organization', prefixes: ['team.'] },
  service_account: { label: 'Service accounts', prefixes: ['service_account.'] },
  integration: { label: 'Integrations', prefixes: ['integration.'] },
  billing: { label: 'Billing', prefixes: ['billing.'] },
} as const

export type ActivityCategory = keyof typeof ACTIVITY_CATEGORIES
export const ACTIVITY_CATEGORY_KEYS = Object.keys(ACTIVITY_CATEGORIES) as [
  ActivityCategory,
  ...ActivityCategory[],
]

/** MCP tools that change something. A test compares this with the MCP tool catalog. */
export const MCP_TOOL_ACTIONS: Record<string, ActivityAction> = {
  retry_job: 'job.retried',
  promote_job: 'job.promoted',
  pause_queue: 'queue.paused',
  resume_queue: 'queue.resumed',
  resolve_alert_event: 'alert.incident_resolved',
  acknowledge_alert_event: 'alert.incident_acknowledged',
  unacknowledge_alert_event: 'alert.incident_unacknowledged',
  snooze_alert_rule: 'alert.rule_snoozed',
  unsnooze_alert_rule: 'alert.rule_unsnoozed',
}

const perHour = (action: ActivityAction): number | null => {
  const definition = ACTIVITY_ACTIONS[action]
  return 'perHour' in definition ? definition.perHour : null
}

export function isRoutine(action: ActivityAction): boolean {
  return perHour(action) === ROUTINE_ENTRIES_PER_HOUR
}

/** How many a person gets listed one by one in an hour. Null for actions that always are. */
export function entriesPerHour(action: ActivityAction, refused: boolean): number | null {
  // A refused attempt changed nothing, and anyone in the organization can repeat it.
  return refused ? ROUTINE_ENTRIES_PER_HOUR : perHour(action)
}

type FirstWord<Text extends string> = Text extends `${infer Word} ${string}` ? Word : Text

/**
 * How each label starts after "Tried to". Typed by the labels, so a new action whose first word
 * is missing here does not compile. Null for entries that are no attempt of a person.
 */
const INFINITIVES: Record<
  FirstWord<(typeof ACTIVITY_ACTIONS)[ActivityAction]['label']>,
  string | null
> = {
  Acknowledged: 'acknowledge',
  Actions: null,
  Added: 'add',
  Cancelled: 'cancel',
  Changed: 'change',
  Chose: 'choose',
  Cleaned: 'clean',
  Cleared: 'clear',
  Connected: 'connect',
  Created: 'create',
  Declined: 'decline',
  Deleted: 'delete',
  Disconnected: 'disconnect',
  Ended: 'end',
  Exported: 'export',
  Invited: 'invite',
  Joined: 'join',
  Left: 'leave',
  Made: 'make',
  More: null,
  Opened: 'open',
  Paused: 'pause',
  Plan: null,
  Purged: 'purge',
  Ran: 'run',
  Reconnected: 'reconnect',
  Removed: 'remove',
  Replaced: 'replace',
  Resolved: 'resolve',
  Resumed: 'resume',
  Retried: 'retry',
  Revoked: 'revoke',
  Sent: 'send',
  Snoozed: 'snooze',
  Started: 'start',
  Suspended: null,
}

/**
 * "Paused queue", or "Tried to pause queue" when it was refused or failed: the first would read
 * as if it had happened.
 */
export function activityLabel(action: string, outcome: ActivityOutcome): string {
  // Unknown names can come from a newer release after a rollback; show rather than hide them.
  if (!Object.hasOwn(ACTIVITY_ACTIONS, action)) {
    return outcome === 'success' ? action : `Tried: ${action}`
  }
  const { label } = ACTIVITY_ACTIONS[action as ActivityAction]
  if (outcome === 'success') return label
  const [first = '', ...rest] = label.split(' ')
  const verb = INFINITIVES[first as keyof typeof INFINITIVES]
  return verb ? ['Tried to', verb, ...rest].join(' ') : label
}

/**
 * What each changing route is recorded as. The recorder covers every changing route of the
 * signed-in API, listed or not; this list gives it a name. `routes.test.ts` fails for a route
 * that is in neither list.
 */
export const RECORDED_ROUTES: Record<string, ActivityAction> = {
  'POST /api/connections': 'connection.created',
  'PATCH /api/connections/:id': 'connection.updated',
  'DELETE /api/connections/:id': 'connection.deleted',
  'POST /api/connections/:id/reconnect': 'connection.reconnected',
  'POST /api/connectors': 'connection.created',
  'POST /api/connectors/:id/rotate': 'connection.connector_token_created',
  'POST /api/connectors/:id/revoke': 'connection.connector_token_revoked',
  'POST /api/billing/checkout': 'billing.checkout_started',
  'POST /api/billing/checkout/cancel': 'billing.checkout_cancelled',
  'POST /api/billing/portal': 'billing.portal_opened',
  'PUT /api/billing/allocation': 'billing.allocation_changed',
  'POST /api/service-accounts': 'service_account.created',
  'POST /api/service-accounts/:id/rotate': 'service_account.token_rotated',
  'PATCH /api/service-accounts/:id': 'service_account.updated',
  'DELETE /api/service-accounts/:id': 'service_account.deleted',
  'POST /api/alerts/destinations': 'alert.destination_created',
  'PATCH /api/alerts/destinations/:destinationId': 'alert.destination_updated',
  'DELETE /api/alerts/destinations/:destinationId': 'alert.destination_deleted',
  'POST /api/alerts/webhook-destinations': 'alert.destination_created',
  'PATCH /api/alerts/webhook-destinations/:destinationId': 'alert.destination_updated',
  'DELETE /api/alerts/webhook-destinations/:destinationId': 'alert.destination_deleted',
  'POST /api/alerts/events/:eventId/resolve': 'alert.incident_resolved',
  'POST /api/alerts/events/:eventId/acknowledge': 'alert.incident_acknowledged',
  'DELETE /api/alerts/events/:eventId/acknowledge': 'alert.incident_unacknowledged',
  'PUT /api/alerts/integrations/linear': 'integration.linear_updated',
  'DELETE /api/alerts/integrations/linear': 'integration.linear_disconnected',
  'PATCH /api/integrations/slack': 'integration.slack_updated',
  'DELETE /api/integrations/slack': 'integration.slack_disconnected',
  'POST /api/c/:connectionId/alerts/rules': 'alert.rule_created',
  'PATCH /api/c/:connectionId/alerts/rules/:ruleId': 'alert.rule_updated',
  'DELETE /api/c/:connectionId/alerts/rules/:ruleId': 'alert.rule_deleted',
  'POST /api/c/:connectionId/alerts/rules/:ruleId/snooze': 'alert.rule_snoozed',
  'DELETE /api/c/:connectionId/alerts/rules/:ruleId/snooze': 'alert.rule_unsnoozed',
  'POST /api/c/:connectionId/alerts/events/resolve-bulk': 'alert.incident_resolved',
  'POST /api/c/:connectionId/alerts/events/:eventId/resolve': 'alert.incident_resolved',
  'POST /api/c/:connectionId/alerts/events/:eventId/acknowledge': 'alert.incident_acknowledged',
  'DELETE /api/c/:connectionId/alerts/events/:eventId/acknowledge': 'alert.incident_unacknowledged',
  'POST /api/c/:connectionId/alerts/events/:eventId/deliveries/:deliveryId/retry':
    'alert.delivery_retried',
  'POST /api/c/:connectionId/queues/:queueName/pause': 'queue.paused',
  'POST /api/c/:connectionId/queues/:queueName/resume': 'queue.resumed',
  'PUT /api/c/:connectionId/queues/:queueName/flow-controls': 'queue.flow_controls_updated',
  'POST /api/c/:connectionId/queues/:queueName/flow-controls/clear-rate-limit':
    'queue.rate_limit_cleared',
  'POST /api/c/:connectionId/queues/:queueName/clean': 'queue.cleaned',
  'POST /api/c/:connectionId/queues/:queueName/purge': 'queue.purged',
  'POST /api/c/:connectionId/queues/:queueName/obliterate': 'queue.obliterated',
  'DELETE /api/c/:connectionId/queues/:queueName': 'queue.deleted',
  'DELETE /api/c/:connectionId/queues/:queueName/jobs/:jobId/logs': 'job.logs_cleared',
  'POST /api/c/:connectionId/queues/:queueName/jobs/:jobId/logs/clear': 'job.logs_cleared',
  'POST /api/c/:connectionId/queues/:queueName/jobs/:jobId/stacktraces/clear':
    'job.stacktraces_cleared',
  'POST /api/c/:connectionId/queues/:queueName/jobs/:jobId/data': 'job.data_updated',
  'POST /api/c/:connectionId/queues/:queueName/jobs/:jobId/retry': 'job.retried',
  'POST /api/c/:connectionId/queues/:queueName/jobs/retry': 'job.retried',
  'POST /api/c/:connectionId/queues/:queueName/failed-groups/retry': 'job.retried',
  'POST /api/c/:connectionId/queues/:queueName/jobs/remove': 'job.removed',
  'POST /api/c/:connectionId/queues/:queueName/jobs/invoke': 'job.promoted',
  'POST /api/c/:connectionId/queues/:queueName/jobs': 'job.added',
  'POST /api/c/:connectionId/scheduled-jobs/queue/:queueName': 'scheduler.created',
  'PUT /api/c/:connectionId/scheduled-jobs/queue/:queueName/:schedulerId': 'scheduler.updated',
  'DELETE /api/c/:connectionId/scheduled-jobs/queue/:queueName/:schedulerId': 'scheduler.deleted',
  'DELETE /api/c/:connectionId/redis-keys/:key': 'redis_key.deleted',
}

/** Not recorded: these change nothing in the organization or in its Redis. */
export const UNRECORDED_ROUTES: ReadonlySet<string> = new Set([
  // Tests of something not saved yet, or a sample message.
  'POST /api/connections/test',
  'POST /api/alerts/destinations/:destinationId/test',
  'POST /api/alerts/webhook-destinations/:destinationId/test',
  'POST /api/alerts/integrations/linear/test',
  'POST /api/integrations/slack/test',
  'POST /api/c/:connectionId/alerts/rules/:ruleId/test',
  'POST /api/c/:connectionId/alerts/webhooks/test',
  // Only send the person to Linear or Slack. Coming back connected is recorded by the callback.
  'POST /api/alerts/integrations/linear/connect',
  'POST /api/integrations/slack/connect',
  // Read the plan from Stripe again. A plan that differs is recorded as "Plan changed".
  'POST /api/billing/checkout/confirm',
  'POST /api/billing/refresh',
  // Open to viewers, see `OPEN_TO_VIEWERS`.
  'PUT /api/user-settings',
  'PUT /api/user-settings/weekly-email',
  'POST /api/connectors/:id/check',
  'POST /api/c/:connectionId/queues/discovery',
  'POST /api/billing/events/upgrade-prompt',
])

/** Better Auth's organization endpoints, recorded by `auth-activity.ts`. */
export const RECORDED_AUTH_ACTIONS: Record<string, ActivityAction> = {
  create: 'team.organization_created',
  update: 'team.organization_updated',
  delete: 'team.organization_deleted',
  'invite-member': 'team.member_invited',
  'cancel-invitation': 'team.invitation_cancelled',
  'accept-invitation': 'team.invitation_accepted',
  'reject-invitation': 'team.invitation_declined',
  'update-member-role': 'team.role_changed',
  'remove-member': 'team.member_removed',
  leave: 'team.member_left',
}

/** Only touch the caller's own session, or read. */
export const UNRECORDED_AUTH_ACTIONS: ReadonlySet<string> = new Set([
  'set-active',
  'check-slug',
  'has-permission',
])
