/**
 * Everything the activity log can contain. The part before the dot is the category that people
 * filter by. `routine` marks frequent actions that destroy nothing: they have a lower hourly
 * limit per person than the rest (see `recorder.ts`).
 */
export const ACTIVITY_ACTIONS = {
  'connection.created': { label: 'Added connection' },
  'connection.updated': { label: 'Changed connection' },
  'connection.deleted': { label: 'Deleted connection' },
  'connection.url_viewed': { label: 'Opened connection with its Redis URL' },
  'redis_key.deleted': { label: 'Deleted Redis key' },

  'queue.paused': { label: 'Paused queue' },
  'queue.resumed': { label: 'Resumed queue' },
  'queue.flow_controls_updated': { label: 'Changed flow controls' },
  'queue.rate_limit_cleared': { label: 'Cleared rate limit window' },
  'queue.cleaned': { label: 'Cleaned jobs from queue' },
  'queue.purged': { label: 'Purged queue' },
  'queue.obliterated': { label: 'Deleted queue with all its jobs' },
  'queue.deleted': { label: 'Deleted empty queue' },

  'job.added': { label: 'Added job', routine: true },
  'job.retried': { label: 'Retried jobs', routine: true },
  'job.promoted': { label: 'Ran delayed jobs now', routine: true },
  'job.data_updated': { label: 'Changed job data' },
  'job.removed': { label: 'Removed jobs' },
  'job.logs_cleared': { label: 'Cleared job logs' },
  'job.stacktraces_cleared': { label: 'Cleared job stack traces' },

  'scheduler.created': { label: 'Created scheduler' },
  'scheduler.updated': { label: 'Changed scheduler' },
  'scheduler.deleted': { label: 'Deleted scheduler' },

  'alert.rule_created': { label: 'Created alert rule' },
  'alert.rule_updated': { label: 'Changed alert rule' },
  'alert.rule_deleted': { label: 'Deleted alert rule' },
  'alert.rule_snoozed': { label: 'Snoozed alert rule' },
  'alert.rule_unsnoozed': { label: 'Ended alert rule snooze' },
  'alert.destination_created': { label: 'Added alert destination' },
  'alert.destination_updated': { label: 'Changed alert destination' },
  'alert.destination_deleted': { label: 'Deleted alert destination' },
  'alert.incident_acknowledged': { label: 'Acknowledged incident', routine: true },
  'alert.incident_unacknowledged': { label: 'Removed acknowledgement', routine: true },
  'alert.incident_resolved': { label: 'Resolved incidents', routine: true },
  'alert.delivery_retried': { label: 'Sent alert again', routine: true },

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
} as const satisfies Record<string, { label: string; routine?: true }>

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

export function isRoutine(action: ActivityAction): boolean {
  return 'routine' in ACTIVITY_ACTIONS[action]
}

/** Unknown names can come from a newer release after a rollback; show them rather than hide them. */
export function activityLabel(action: string): string {
  return Object.hasOwn(ACTIVITY_ACTIONS, action)
    ? ACTIVITY_ACTIONS[action as ActivityAction].label
    : action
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
