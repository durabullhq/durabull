import { createFixtures } from '@/demo/fixtures'
import type { AlertRuleRecord } from '@/hooks/use-alerts'

/** The demo's invented examples, frozen at one moment so stories never change. */
export const timestamp = Date.parse('2026-10-08T12:00:00Z')

const fixtures = createFixtures(timestamp)
export const {
  user,
  organization: organizationFixture,
  connections,
  payload,
  job,
  rule,
  event,
  destinations,
  scheduler,
  discovery,
} = fixtures

const watchesAll = { ...rule, queueFilterMode: 'exclude' as const, filterQueueNames: [] }
export const rules: AlertRuleRecord[] = [
  rule,
  {
    ...watchesAll,
    id: 'demo-workers-rule',
    name: 'Workers are gone',
    type: 'workers_missing',
    config: { minWorkers: 1, missingMinutes: 5, onlyWhenWaiting: true },
    cannotCheck:
      'Workers cannot be checked: the Redis user of this connection may not run CLIENT LIST and INFO.',
  },
  {
    ...watchesAll,
    id: 'demo-schedule-rule',
    name: 'Missed scheduled job in any of the queues for nightly reports and billing',
    type: 'schedule_missed',
    config: { graceMinutes: 10 },
  },
]

export const members = [
  {
    id: 'demo-member',
    userId: user.id,
    organizationId: 'demo-org',
    role: 'owner',
    createdAt: new Date('2026-01-01'),
    user,
  },
  ...[
    { id: 'demo-operator', name: 'Sam Rivera', email: 'sam@example.com', role: 'member' },
    { id: 'demo-viewer', name: 'Vic Lane', email: 'vic@example.com', role: 'viewer' },
  ].map(({ role, ...person }) => ({
    id: `${person.id}-member`,
    userId: person.id,
    organizationId: 'demo-org',
    role,
    createdAt: new Date('2026-02-01'),
    user: { ...user, ...person },
  })),
]
export const counts = {
  waiting: 128,
  active: 12,
  delayed: 8,
  completed: 84592,
  failed: 7,
  paused: 0,
  prioritized: 3,
}
export const queues = ['email:receipts', 'image:resize', 'billing:invoices'].map((name, index) => ({
  name,
  status: index === 2 ? 'paused' : 'active',
  isPaused: index === 2,
  discoveryState: 'confirmed',
  jobCounts: { ...counts, waiting: 128 - index * 30 },
}))
export const jobs = ['failed', 'active', 'completed', 'waiting', 'delayed'].map(
  (status, index) => ({
    ...job,
    id: `job-${1042 + index}`,
    status,
    attemptsMade: status === 'failed' ? 3 : 1,
  })
)
export const workers = [
  {
    id: 'demo-worker',
    name: 'worker-us-west',
    addr: '127.0.0.1:6379',
    address: '127.0.0.1',
    age: 3600,
    idle: 1,
    db: 0,
    queueName: 'email:receipts',
    connectionName: 'Production',
  },
]
