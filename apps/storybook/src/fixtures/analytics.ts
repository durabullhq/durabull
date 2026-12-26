import { createQueueMetrics, createRedisHealth } from '@/demo/fixtures'
import { counts, timestamp } from './data'

export const redisHealth = createRedisHealth(timestamp, 60)
export const metrics = createQueueMetrics({
  queueName: 'email:receipts',
  now: timestamp,
  windowMinutes: 60,
  rate: 20,
  failuresAt: (minutesAgo) => (minutesAgo % 9 === 4 ? 1 : 0),
  counts: { ...counts, waitingChildren: 0 },
  schedulersCount: 1,
  workers: [
    {
      id: 'demo-worker',
      name: 'worker-us-west',
      address: '127.0.0.1',
      ageMs: 3600000,
      idleMs: 1000,
      raw: {},
    },
  ],
})
