import type { FailedJobGroupsResponse } from '@/hooks/use-queues'
import { job, timestamp } from './data'

const causes: Array<[jobName: string, pattern: string | null, reason: string | null, n: number]> = [
  [
    'send-receipt',
    'Demo email provider returned HTTP 503.',
    'Demo email provider returned HTTP 503.',
    412,
  ],
  ['send-receipt', 'connect ECONNREFUSED <ip>:5432', 'connect ECONNREFUSED 10.0.4.17:5432', 301],
  [
    'render-invoice',
    'Template for order <n> could not be rendered: Cannot read properties of undefined (reading \'currency\') while formatting the total of "<value>"',
    'Template for order 1042 could not be rendered: Cannot read properties of undefined (reading \'currency\') while formatting the total of "2 shirts"',
    86,
  ],
  ['send-receipt', null, null, 19],
  ['send-reminder', 'No such customer: cus_<id>', 'No such customer: cus_9s6XKzkNRiz8i3', 1],
]

/** 819 of the newest thousand in five causes, and a long tail beyond the listed groups. */
export function failedJobGroupsFixture(empty = false): FailedJobGroupsResponse {
  if (empty) {
    return {
      groups: [],
      rest: { groups: 0, jobs: 0 },
      examined: 0,
      total: 0,
      limited: false,
      window: null,
    }
  }
  return {
    groups: causes.map(([jobName, pattern, reason, count], index) => ({
      id: String(index).padStart(32, '0'),
      jobName,
      pattern,
      count,
      firstSeen: timestamp - (count > 1 ? 7_200_000 : index * 60_000),
      lastSeen: timestamp - index * 60_000,
      example: { jobId: index === 0 ? job.id : `job-${2000 + index}`, reason },
    })),
    rest: { groups: 37, jobs: 181 },
    examined: 1_000,
    total: 5_432,
    limited: true,
    window: { newest: timestamp, oldest: timestamp - 7_200_000, oldestJobId: 'job-1' },
  }
}
