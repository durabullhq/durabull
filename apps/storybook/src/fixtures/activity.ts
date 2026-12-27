import type { ActivityEntry, ActivityResponse } from '@/hooks/use-activity'
import { user } from './data'

const base: ActivityEntry = {
  id: '',
  createdAt: '',
  source: 'app',
  sourceLabel: 'App',
  actorId: user.id,
  actorName: user.name,
  clientName: null,
  action: '',
  label: '',
  outcome: 'success',
  connectionId: null,
  connectionName: null,
  queueName: null,
  targetId: null,
  targetName: null,
  count: null,
  detail: null,
}
const production = { connectionId: 'demo-redis', connectionName: 'Production' }

/** One entry of each kind the page draws differently, newest first. */
const samples: Partial<ActivityEntry>[] = [
  {
    ...production,
    action: 'queue.purged',
    label: 'Purged queue',
    queueName: 'email:receipts',
    count: 12_480,
    detail: { statuses: ['wait', 'delayed'] },
  },
  {
    ...production,
    source: 'mcp',
    sourceLabel: 'MCP',
    clientName: 'Claude',
    action: 'job.retried',
    label: 'Retried jobs',
    queueName: 'email:receipts',
    targetId: 'demo-job-42',
  },
  {
    ...production,
    source: 'service_account',
    sourceLabel: 'Service account',
    actorId: 'demo-bot',
    actorName: 'Nightly recovery',
    action: 'queue.paused',
    label: 'Tried to pause queue',
    outcome: 'refused',
    queueName: 'billing',
  },
  {
    ...production,
    source: 'slack',
    sourceLabel: 'Slack',
    actorId: null,
    actorName: null,
    action: 'alert.incident_acknowledged',
    label: 'Acknowledged incident',
    targetName: 'Failed jobs above 100',
  },
  {
    ...production,
    action: 'job.removed',
    label: 'Tried to remove jobs',
    outcome: 'failed',
    queueName: 'images',
    count: 180,
    detail: { failed: 20 },
  },
  {
    action: 'team.role_changed',
    label: 'Changed role',
    targetId: 'demo-sam',
    targetName: 'Sam Okafor',
    detail: { from: 'member', to: 'admin' },
  },
  {
    connectionId: 'demo-old',
    connectionName: 'Legacy import cluster (deleted)',
    action: 'connection.updated',
    label: 'Changed connection',
    detail: { changed: ['name', 'url'] },
  },
  {
    ...production,
    actorId: 'demo-long',
    actorName: 'Maximiliana Konstantinopolitanskaya-Featherstonehaugh of the Platform Team',
    action: 'scheduler.deleted',
    label: 'Deleted scheduler',
    queueName:
      'tenant-europe-west-1:customer-notifications:transactional:high-priority:retryable:v2',
    targetId: 'send-weekly-digest-to-every-workspace-that-has-not-opted-out-of-product-email',
  },
  {
    source: 'system',
    sourceLabel: 'Durabull',
    actorId: null,
    actorName: null,
    action: 'billing.plan_changed',
    label: 'Plan changed',
    detail: { from: 'team', to: 'business' },
  },
]

export const activity: ActivityResponse = {
  entries: samples.map((sample, index) => ({
    ...base,
    ...sample,
    id: `demo-activity-${index}`,
    createdAt: new Date(Date.UTC(2026, 10, 20, 15, 42) - index * 47 * 60_000).toISOString(),
  })),
  nextCursor: null,
  retentionDays: 90,
  routineEntriesPerHour: 200,
  frequentEntriesPerHour: 2_000,
  maxExportEntries: 10_000,
}
