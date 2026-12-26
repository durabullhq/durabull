/** The queues of the made-up company in the demo, and how their jobs start out. */
import type { ListScheduledJobsResponse } from '@/hooks/use-queues'
import { createFixtures, DAY, HOUR, MINUTE, noise } from './fixtures'

export type DemoJobStatus =
  | 'waiting'
  | 'active'
  | 'delayed'
  | 'prioritized'
  | 'completed'
  | 'failed'
  | 'paused'

export interface DemoJob {
  id: string
  name: string
  status: DemoJobStatus
  data: unknown
  opts: Record<string, unknown>
  progress: number
  attemptsMade: number
  maxAttempts: number
  failedReason?: string
  processedOn?: number
  finishedOn?: number
  timestamp: number
  delay: number
  priority: number
  returnvalue: unknown
  stacktrace: string[]
  logs: string[]
  /** When the job joined the list it waits in. */
  queuedAt: number
  /** When a worker picks the job up. Jobs without it stay as they are. */
  startsAt?: number
  /** Removed on completion, as its options ask. */
  isGone?: boolean
}

export interface DemoWorker {
  id: string
  name: string
  addr: string
  /** Seconds. */
  age: number
  idle: number
}

export interface DemoScheduler {
  schedulerId: string
  queueName: string
  jobName: string
  pattern?: string
  every?: number
  timezone?: string
  nextRun: number
  enabled: boolean
  iterationCount: number
  data: ListScheduledJobsResponse['scheduledJobs'][number]['data']
  templateOptions: { attempts: number }
}

/** How long a job that is ready waits for a worker. */
export const PICK_UP_MS = 1200

/** The id BullMQ gives the next run of a scheduler. */
export const nextRunId = (scheduler: DemoScheduler) =>
  `repeat:${scheduler.schedulerId}:${scheduler.nextRun}`

/** The delayed job that BullMQ keeps for the next run of a scheduler. */
export function createNextRun(scheduler: DemoScheduler, now: number): DemoJob {
  const { schedulerId, jobName, data, nextRun, pattern, timezone, every, templateOptions } =
    scheduler
  const delay = nextRun - now
  const repeat = { ...(every ? { every } : { pattern, tz: timezone }), jobId: schedulerId }
  return {
    id: nextRunId(scheduler),
    name: jobName,
    status: 'delayed',
    data,
    opts: { ...templateOptions, repeat, jobId: nextRunId(scheduler), delay, timestamp: now },
    progress: 0,
    attemptsMade: 0,
    maxAttempts: templateOptions.attempts,
    timestamp: now,
    delay,
    priority: 0,
    returnvalue: null,
    stacktrace: [],
    logs: [],
    queuedAt: now,
    startsAt: nextRun + PICK_UP_MS,
  }
}

export interface DemoQueue {
  name: string
  isPaused: boolean
  /** Every pause so far. The last one is still open while the queue is paused. */
  pauses: Array<{ from: number; to: number }>
  /** When jobs finished since the demo was opened. */
  finished: number[]
  jobs: DemoJob[]
  workers: DemoWorker[]
  schedulers: DemoScheduler[]
  /** Jobs finished per minute. */
  rate: number
  failuresAt: (minutesAgo: number) => number
  globalConcurrency: number | null
  globalRateLimit: { max: number; durationMs: number } | null
}

interface QueueSpec {
  name: string
  jobName: string
  data: (n: number) => Record<string, unknown>
  result: unknown
  rate: number
  counts: Partial<Record<Exclude<DemoJobStatus, 'paused'>, number>>
  error?: string
  stack?: string
  failuresAt?: (minutesAgo: number) => number
  /** Paused for this long already. */
  pausedFor?: number
  workers: number
}

/** Minutes ago at which the receipt deliveries on the first queue failed. */
const RECEIPT_FAILURES = [12, 13, 13, 14, 14, 15, 16]

const occasional = (chance: number) => (minutesAgo: number) =>
  noise(minutesAgo + chance * 1000) < chance ? 1 : 0

function stack(error: string, ...frames: string[]) {
  return [
    `Error: ${error}`,
    ...frames.map((frame) => `    at ${frame}`),
    '    at async Worker.processJob (/app/node_modules/bullmq/dist/esm/classes/worker.js:519:28)',
  ].join('\n')
}

const QUEUES: QueueSpec[] = [
  {
    name: 'email:receipts',
    jobName: 'send-receipt',
    data: (n) => ({
      orderId: `order-${n}`,
      recipient: 'customer@example.com',
      items: [{ sku: n % 2 ? 'durabull-mug' : 'durabull-shirt', quantity: (n % 3) + 1 }],
      metadata: { source: 'storefront', sandbox: true },
    }),
    result: { delivered: true, provider: 'example-mail' },
    rate: 22,
    counts: { waiting: 64, active: 6, delayed: 4, completed: 420, failed: 7 },
    failuresAt: (minutesAgo) => RECEIPT_FAILURES.filter((at) => at === minutesAgo).length,
    workers: 3,
  },
  {
    name: 'webhooks:deliver',
    jobName: 'deliver-webhook',
    data: (n) => ({
      endpoint: 'https://hooks.example.com/orders',
      event: n % 2 ? 'order.paid' : 'order.shipped',
      attemptTimeoutMs: 5000,
    }),
    result: { status: 200 },
    rate: 41,
    counts: { waiting: 18, active: 8, delayed: 11, completed: 480, failed: 4 },
    error: 'connect ETIMEDOUT 192.0.2.10:443',
    stack: stack(
      'connect ETIMEDOUT 192.0.2.10:443',
      'TCPConnectWrap.afterConnect [as oncomplete] (node:net:1611:16)',
      'async deliver (/app/src/workers/webhooks.ts:57:22)'
    ),
    failuresAt: occasional(0.05),
    workers: 2,
  },
  {
    name: 'image:resize',
    jobName: 'resize-image',
    data: (n) => ({
      assetId: `asset-${n}`,
      sizes: [320, 640, 1280],
      format: n % 3 ? 'webp' : 'avif',
    }),
    result: { variants: 3 },
    rate: 9,
    counts: { waiting: 212, active: 4, completed: 260, failed: 2 },
    error: 'Input buffer contains unsupported image format',
    stack: stack(
      'Input buffer contains unsupported image format',
      'Sharp.toBuffer (/app/node_modules/sharp/lib/output.js:163:17)',
      'async resizeImage (/app/src/workers/images.ts:31:18)'
    ),
    failuresAt: occasional(0.01),
    workers: 1,
  },
  {
    name: 'billing:invoices',
    jobName: 'create-invoice',
    data: (n) => ({ accountId: `account-${n}`, period: 'previous-month', currency: 'usd' }),
    result: { created: true },
    rate: 3,
    counts: { waiting: 38, completed: 140 },
    pausedFor: 40 * MINUTE,
    workers: 1,
  },
  {
    name: 'search:index',
    jobName: 'index-document',
    data: (n) => ({ documentId: `doc-${n}`, index: 'products' }),
    result: { indexed: true },
    rate: 64,
    counts: { waiting: 5, active: 3, prioritized: 3, completed: 500 },
    workers: 2,
  },
  {
    name: 'reports:nightly',
    jobName: 'build-report',
    data: (n) => ({ reportId: `report-${n}`, range: 'yesterday' }),
    result: { rows: 18240 },
    rate: 0.2,
    counts: { completed: 30, failed: 1 },
    error: 'Report source returned no rows',
    stack: stack(
      'Report source returned no rows',
      'buildReport (/app/src/workers/reports.ts:74:11)'
    ),
    workers: 1,
  },
]

const STAGING_QUEUES: QueueSpec[] = QUEUES.slice(0, 3).map((spec) => ({
  ...spec,
  rate: 1,
  counts: { waiting: 2, completed: 24 },
  failuresAt: undefined,
  pausedFor: undefined,
  workers: 1,
}))

function createJobs(spec: QueueSpec, now: number): DemoJob[] {
  const { counts } = spec
  const receipts = spec.name === 'email:receipts'
  const example = createFixtures(now).job
  const jobs: DemoJob[] = []
  const add = (
    status: DemoJobStatus,
    count: number | undefined,
    build: (index: number) => Partial<DemoJob>
  ) => {
    for (let index = 0; index < (count ?? 0); index++) {
      jobs.push({
        id: '',
        name: spec.jobName,
        status,
        data: null,
        opts: example.opts,
        progress: 0,
        attemptsMade: 0,
        maxAttempts: 3,
        timestamp: now,
        delay: 0,
        priority: 0,
        returnvalue: null,
        stacktrace: [],
        logs: [],
        queuedAt: now,
        ...build(index),
      })
    }
  }

  const spacing = MINUTE / Math.max(spec.rate, 0.2)
  add('waiting', counts.waiting, (index) => ({
    timestamp: now - 4000 - index * Math.min(spacing, 2500),
  }))
  add('prioritized', counts.prioritized, (index) => ({
    timestamp: now - 3000 - index * 1500,
    priority: (index % 2) + 1,
    opts: { ...example.opts, priority: (index % 2) + 1 },
  }))
  add('active', counts.active, (index) => ({
    timestamp: now - 9000 - index * 700,
    processedOn: now - 1500 - index * 400,
    progress: 20 + ((index * 17) % 70),
    logs: ['Picked up by worker'],
  }))
  add('delayed', counts.delayed, (index) => {
    const timestamp = now - 2 * MINUTE - index * 9000
    const delay = (index + 1) * 10 * MINUTE
    return {
      timestamp,
      delay,
      opts: { ...example.opts, delay },
      startsAt: timestamp + delay + PICK_UP_MS,
    }
  })
  add('failed', counts.failed, (index) => {
    const finishedOn = receipts
      ? now - RECEIPT_FAILURES[index] * MINUTE - index * 1000
      : now - (index + 1) * 47 * MINUTE
    return {
      timestamp: finishedOn - 9000,
      processedOn: finishedOn - 1400,
      finishedOn,
      attemptsMade: 3,
      failedReason: receipts ? example.failedReason : spec.error,
      stacktrace: receipts ? example.stacktrace : Array.from({ length: 3 }, () => spec.stack ?? ''),
      logs: ['Attempt 1 failed, retrying in 1s', 'Attempt 2 failed, retrying in 2s', 'Giving up'],
    }
  })
  add('completed', counts.completed, (index) => {
    const finishedOn =
      now - (spec.pausedFor ?? 0) - 5000 - Math.round((index + noise(index)) * spacing)
    return {
      timestamp: finishedOn - 2600,
      processedOn: finishedOn - 400 - Math.round(noise(index + 1) * 900),
      finishedOn,
      attemptsMade: 1,
      progress: 100,
      returnvalue: spec.result,
      logs: ['Picked up by worker', 'Done'],
    }
  })

  jobs.sort((a, b) => b.timestamp - a.timestamp)
  // Ids rise with time. The newest failed job is always job-1042, so a link to
  // it keeps working after a refresh.
  const anchor = Math.max(
    0,
    jobs.findIndex((job) => job.status === 'failed')
  )
  for (const [index, job] of jobs.entries()) {
    const n = 1042 + anchor - index
    job.id = `job-${n}`
    job.data = spec.data(n)
    job.queuedAt = job.timestamp
  }
  return jobs
}

export function createDemoQueues(now: number, staging: boolean): DemoQueue[] {
  const { scheduler } = createFixtures(now)
  return (staging ? STAGING_QUEUES : QUEUES).map((spec, position) => {
    const short = spec.name.split(':')[0]
    const schedulers: DemoScheduler[] = []
    if (!staging && spec.name === 'email:receipts') {
      const { recentFailedCount: _count, lastFailedAt: _time, ...daily } = scheduler
      schedulers.push(daily)
    }
    if (!staging && spec.name === 'reports:nightly') {
      schedulers.push({
        schedulerId: 'nightly-report',
        queueName: spec.name,
        jobName: spec.jobName,
        pattern: '30 2 * * *',
        timezone: 'UTC',
        nextRun: Math.floor((now - 2.5 * HOUR) / DAY) * DAY + DAY + 2.5 * HOUR,
        enabled: true,
        iterationCount: 212,
        data: { range: 'yesterday' },
        templateOptions: { attempts: 3 },
      })
    }
    if (!staging && spec.name === 'search:index') {
      schedulers.push({
        schedulerId: 'refresh-index',
        queueName: spec.name,
        jobName: 'refresh-index',
        every: 15 * MINUTE,
        nextRun: Math.ceil((now + 1) / (15 * MINUTE)) * 15 * MINUTE,
        enabled: true,
        iterationCount: 4821,
        data: { index: 'products' },
        templateOptions: { attempts: 1 },
      })
    }
    return {
      name: spec.name,
      isPaused: spec.pausedFor !== undefined,
      pauses: spec.pausedFor ? [{ from: now - spec.pausedFor, to: Infinity }] : [],
      finished: [],
      jobs: [
        ...createJobs(spec, now),
        ...schedulers.map((item) => createNextRun(item, now - 2 * MINUTE)),
      ],
      workers: Array.from({ length: spec.workers }, (_, index) => ({
        id: `${staging ? 'staging' : 'worker'}-${position}-${index}`,
        name: `${short}-worker-${index + 1}`,
        addr: `10.0.${position + 1}.${index + 11}:50${position}${index}2`,
        age: (3 + position) * 3600 + index * 640,
        idle: index,
      })),
      schedulers,
      rate: spec.rate,
      failuresAt: spec.failuresAt ?? (() => 0),
      globalConcurrency: spec.name === 'image:resize' && !staging ? 4 : null,
      globalRateLimit: null,
    }
  })
}
