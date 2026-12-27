import type { FailedJobGroupsResponse } from '@/hooks/use-queues'
import { job, timestamp } from './data'

const causes: Array<[jobName: string, pattern: string | null, reason: string | null, n: number]> = [
  [
    'send-receipt',
    'Demo email provider returned HTTP 503.',
    'Demo email provider returned HTTP 503.',
    412,
  ],
  [
    'send-receipt',
    'connect ECONNREFUSED 10.0.4.17:5432',
    'connect ECONNREFUSED 10.0.4.17:5432',
    301,
  ],
  [
    'render-invoice',
    'Template for order <n> could not be rendered: Cannot read properties of undefined (reading \'currency\') while formatting the total of "<n> shirts"',
    'Template for order 1042 could not be rendered: Cannot read properties of undefined (reading \'currency\') while formatting the total of "2 shirts"',
    86,
  ],
  [
    'render-invoice',
    'Invalid `prisma.invoice.create()` invocation in /app/src/jobs/render-invoice.ts:42:<n> <n> const total = await sumLines(order) → <n> await prisma.invoice.create({ data: { orderId: order.id, total, currency: order.currency, customerId: order.customerId } }) Unique constraint failed on the fields: (`number`)',
    'Invalid `prisma.invoice.create()` invocation in /app/src/jobs/render-invoice.ts:42:26 41 const total = await sumLines(order) → 42 await prisma.invoice.create({ data: { orderId: order.id, total, currency: order.currency, customerId: order.customerId } }) Unique constraint failed on the fields: (`number`)',
    48,
  ],
  [
    'render-invoice',
    'Invalid `prisma.invoice.create()` invocation in /app/src/jobs/render-invoice.ts:42:<n> <n> const total = await sumLines(order) → <n> await prisma.invoice.create({ data: { orderId: order.id, total, currency: order.currency, customerId: order.customerId } }) Foreign key constraint violated on the fields: (`customerId`)',
    'Invalid `prisma.invoice.create()` invocation in /app/src/jobs/render-invoice.ts:42:26 41 const total = await sumLines(order) → 42 await prisma.invoice.create({ data: { orderId: order.id, total, currency: order.currency, customerId: order.customerId } }) Foreign key constraint violated on the fields: (`customerId`)',
    44,
  ],
  ['send-receipt', null, null, 19],
  ['send-reminder', 'No such customer: cus_<id>', 'No such customer: cus_9s6XKzkNRiz8i3', 1],
]

/** Most of the newest thousand in a few causes, and a long tail beyond the listed groups. */
export function failedJobGroupsFixture(empty = false): FailedJobGroupsResponse {
  if (empty) {
    return {
      groups: [],
      rest: { groups: 0, jobs: 0 },
      examined: 0,
      total: 0,
      limited: false,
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
      failures: Array.from({ length: count }, (_, job) => `${index}-${job}`.padEnd(16, '_')),
    })),
    rest: { groups: 37, jobs: 89 },
    examined: 1_000,
    total: 5_432,
    limited: true,
  }
}
