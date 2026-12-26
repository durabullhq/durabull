import { createFixtures } from '@/demo/fixtures'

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

export const members = [
  {
    id: 'demo-member',
    userId: user.id,
    organizationId: 'demo-org',
    role: 'owner',
    createdAt: new Date('2026-01-01'),
    user,
  },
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
