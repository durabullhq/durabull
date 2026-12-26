/**
 * The API the demo talks to: it answers the dashboard's own requests from data
 * held in this browser tab. Changes last until the page is reloaded.
 */
import type { AlertEventRecord, AlertRuleMutationInput, AlertRuleRecord } from '@/hooks/use-alerts'
import type {
  GetJobResponse,
  GetQueueResponse,
  ListQueuesResponse,
  ListScheduledJobsResponse,
  ListWorkersResponse,
  QueueFlowControlsResponse,
} from '@/hooks/use-queues'
import { APP_BUILD_INFO } from '@/lib/app-version'
import {
  createFixtures,
  createQueueMetrics,
  createRedisHealth,
  DEMO_CONNECTION_ID,
  DEMO_STAGING_ID,
  HOUR,
  MINUTE,
} from './fixtures'
import { createDemoQueues, type DemoJob, type DemoJobStatus, type DemoQueue } from './queues'

export const DEMO_REFUSAL =
  'Not available in the demo, which runs on made-up data in your browser. Connect your own Redis to do this.'

/** How long a job started by the visitor waits, and then runs. */
const PICK_UP_MS = 1200
const RUN_MS = 2500
const FINISHED_STATUSES: DemoJobStatus[] = ['completed', 'failed']

class DemoError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message)
  }
}

interface DemoRequest {
  params: string[]
  query: URLSearchParams
  // biome-ignore lint/suspicious/noExplicitAny: bodies come from the dashboard's own typed client
  body: any
}

interface JobOptions {
  jobId?: string
  delay?: number
  priority?: number
  attempts?: number
  [option: string]: unknown
}

type Handler = (request: DemoRequest) => unknown

export function createDemoApi(clock: () => number = Date.now) {
  const createdAt = clock()
  const fixtures = createFixtures(createdAt)
  const queuesByConnection = new Map([
    [DEMO_CONNECTION_ID, createDemoQueues(createdAt, false)],
    [DEMO_STAGING_ID, createDemoQueues(createdAt, true)],
  ])
  const { rules, events } = createAlerts(fixtures, createdAt)
  const keys = createKeys()
  let nextId = 1

  // --- Queues and jobs ------------------------------------------------------

  function queuesOf(connectionId: string): DemoQueue[] {
    const queues = queuesByConnection.get(connectionId)
    if (!queues) throw new DemoError(404, 'Connection not found')
    for (const queue of queues) settle(queue)
    return queues
  }

  function queueOf(params: string[]): DemoQueue {
    const queue = queuesOf(params[0]).find((candidate) => candidate.name === params[1])
    if (!queue) throw new DemoError(404, `There is no queue named "${params[1]}" in the demo.`)
    return queue
  }

  function jobOf(params: string[]): DemoJob {
    const job = queueOf(params).jobs.find((candidate) => candidate.id === params[2])
    if (!job) throw new DemoError(404, 'Job not found')
    return job
  }

  /** Moves jobs the visitor started along, by the time that has passed. */
  function settle(queue: DemoQueue) {
    const now = clock()
    for (const job of queue.jobs) {
      if (job.startsAt === undefined) continue
      if (job.status !== 'active') {
        if (now < job.startsAt || queue.isPaused) continue
        job.status = 'active'
        job.processedOn = job.startsAt
        job.attemptsMade += 1
        job.logs = [...job.logs, `Attempt ${job.attemptsMade}: picked up by worker`]
      }
      const finishedOn = job.startsAt + RUN_MS
      if (now < finishedOn) continue
      job.status = 'completed'
      job.finishedOn = finishedOn
      job.progress = 100
      job.returnvalue = { ok: true }
      job.logs = [...job.logs, `Attempt ${job.attemptsMade}: done`]
      job.startsAt = undefined
    }
  }

  function start(job: DemoJob, delay = 0) {
    job.status = delay > 0 ? 'delayed' : job.priority > 0 ? 'prioritized' : 'waiting'
    job.startsAt = clock() + delay + PICK_UP_MS
    job.failedReason = undefined
    job.finishedOn = undefined
    job.returnvalue = null
    job.progress = 0
  }

  function addJob(queue: DemoQueue, name: string, data: unknown, options: JobOptions) {
    const { delay = 0, priority = 0, attempts = 1 } = options
    const id = options.jobId || `demo-${nextId++}`
    const existing = queue.jobs.find((job) => job.id === id)
    if (existing) return existing
    const job: DemoJob = {
      id,
      name,
      status: 'waiting',
      data,
      opts: options,
      progress: 0,
      attemptsMade: 0,
      maxAttempts: attempts,
      timestamp: clock(),
      delay,
      priority,
      returnvalue: null,
      stacktrace: [],
      logs: [],
    }
    start(job, delay)
    queue.jobs.unshift(job)
    return job
  }

  /** BullMQ reports the waiting jobs of a paused queue as paused. */
  const statusOf = (queue: DemoQueue, job: DemoJob): DemoJobStatus =>
    queue.isPaused && job.status === 'waiting' ? 'paused' : job.status

  function countsOf(queue: DemoQueue) {
    const counts = {
      waiting: 0,
      active: 0,
      delayed: 0,
      completed: 0,
      failed: 0,
      paused: 0,
      prioritized: 0,
    }
    for (const job of queue.jobs) counts[statusOf(queue, job)] += 1
    return counts
  }

  const listItem = (queue: DemoQueue) => ({
    name: queue.name,
    status: queue.isPaused ? ('paused' as const) : ('active' as const),
    jobCounts: countsOf(queue),
    isPaused: queue.isPaused,
    discoveryState: 'confirmed' as const,
  })

  const summary = (queue: DemoQueue, job: DemoJob) => ({
    id: job.id,
    name: job.name,
    status: statusOf(queue, job),
    data: job.data as GetJobResponse['data'],
    progress: job.progress,
    attemptsMade: job.attemptsMade,
    maxAttempts: job.maxAttempts,
    failedReason: job.failedReason,
    processedOn: job.processedOn,
    finishedOn: job.finishedOn,
    timestamp: job.timestamp,
    delay: job.delay,
    priority: job.priority,
  })

  function discovery(connectionId: string) {
    const total = queuesOf(connectionId).length
    const indexed = { ...fixtures.discovery.indexed, total, confirmed: total }
    return { ...fixtures.discovery, indexed }
  }

  const listQueues: Handler = ({ params, query }) => {
    const all = queuesOf(params[0]).map(listItem)
    const search = query.get('search')?.toLowerCase() ?? ''
    const status = query.get('status')
    const sortBy = query.get('sortBy') ?? 'name'
    const direction = query.get('sortOrder') === 'desc' ? -1 : 1
    const filtered = all
      .filter((queue) => queue.name.includes(search) && (!status || queue.status === status))
      .sort((a, b) => {
        const difference =
          sortBy === 'name' || sortBy === 'status'
            ? a[sortBy].localeCompare(b[sortBy])
            : a.jobCounts[sortBy as DemoJobStatus] - b.jobCounts[sortBy as DemoJobStatus]
        return direction * difference || a.name.localeCompare(b.name)
      })
    const total = (key: DemoJobStatus) => all.reduce((sum, queue) => sum + queue.jobCounts[key], 0)
    const { items, ...page } = paginate(filtered, query, 50)
    return {
      queues: items,
      ...page,
      totalPages: Math.max(1, page.totalPages),
      totalUnfiltered: all.length,
      totalJobCounts: {
        waiting: total('waiting'),
        active: total('active'),
        delayed: total('delayed'),
        completed: total('completed'),
        failed: total('failed'),
        prioritized: total('prioritized'),
      },
      discovery: discovery(params[0]),
    } satisfies ListQueuesResponse
  }

  const listJobs: Handler = ({ params, query }) => {
    const queue = queueOf(params)
    const status = query.get('status')
    const name = query.get('name')?.toLowerCase()
    const jobId = query.get('jobId')?.trim().toLowerCase()
    const data = query.get('data')?.trim().toLowerCase()
    const matches = queue.jobs.filter(
      (job) =>
        (!status || statusOf(queue, job) === status) &&
        (!name || job.name.toLowerCase().includes(name)) &&
        (!jobId || job.id.toLowerCase().includes(jobId)) &&
        (!data || JSON.stringify(job.data).toLowerCase().includes(data))
    )
    const pageSize = Number(query.get('pageSize')) || 20
    const from = Number(query.get('cursor')) || 0
    const hasMore = from + pageSize < matches.length
    return {
      jobs: matches.slice(from, from + pageSize).map((job) => summary(queue, job)),
      total: matches.length,
      page: Math.floor(from / pageSize) + 1,
      cursor: String(from),
      nextCursor: hasMore ? String(from + pageSize) : null,
      hasMore,
      pageSize,
      totalPages: Math.ceil(matches.length / pageSize),
    }
  }

  const getJob: Handler = ({ params }) => {
    const job = jobOf(params)
    return {
      ...summary(queueOf(params), job),
      // Asked for one job, BullMQ says waiting even while its queue is paused.
      status: job.status as GetJobResponse['status'],
      failedReason: job.failedReason ?? '',
      opts: job.opts as GetJobResponse['opts'],
      returnvalue: job.returnvalue as GetJobResponse['returnvalue'],
      stacktraceCount: job.stacktrace.length,
      logsCount: 0,
      parentKey: undefined,
    } satisfies GetJobResponse
  }

  const getLogs: Handler = ({ params, query }) => {
    const { logs } = jobOf(params)
    const start = query.get('start')
    if (start !== null) {
      return {
        logs: logs.slice(Number(start)),
        count: logs.length,
        start: Number(start),
        hasMore: false,
      }
    }
    const { items, total, ...page } = paginate(logs, query, 50)
    return { logs: items, count: total, ...page }
  }

  const getStacktraces: Handler = ({ params, query }) => {
    const { stacktrace } = jobOf(params)
    const newestFirst = stacktrace
      .map((text, index) => ({
        attemptNumber: index + 1,
        stacktrace: text,
        isLatest: index === stacktrace.length - 1,
      }))
      .reverse()
    return paginate(newestFirst, query, 20)
  }

  function metricsOf(queue: DemoQueue, windowMinutes: number) {
    const now = clock()
    const elapsedMinutes = Math.floor(now / MINUTE) - Math.floor(createdAt / MINUTE)
    return createQueueMetrics({
      queueName: queue.name,
      now,
      windowMinutes,
      rate: queue.rate,
      failuresAt: (minutesAgo) =>
        minutesAgo < elapsedMinutes ? 0 : queue.failuresAt(minutesAgo - elapsedMinutes),
      counts: { ...countsOf(queue), waitingChildren: 0 },
      isPaused: queue.isPaused,
      workers: queue.workers.map((worker) => ({
        id: worker.id,
        name: worker.name,
        address: worker.addr,
        ageMs: worker.age * 1000,
        idleMs: worker.idle * 1000,
        raw: {},
      })),
      schedulersCount: queue.schedulers.length,
      controls: {
        rateLimitTtlMs: 0,
        rateLimited: false,
        globalConcurrency: queue.globalConcurrency,
        globalRateLimit: queue.globalRateLimit,
      },
    })
  }

  const windowOf = (query: URLSearchParams) => Number(query.get('windowMinutes')) || 60

  function flowControls(queue: DemoQueue): QueueFlowControlsResponse {
    const { active } = countsOf(queue)
    return {
      globalConcurrency: queue.globalConcurrency,
      globalRateLimit: queue.globalRateLimit,
      rateLimitTtlMs: 0,
      rateLimited: false,
      isMaxed: queue.globalConcurrency !== null && active >= queue.globalConcurrency,
      activeCount: active,
    }
  }

  function setPaused(queue: DemoQueue, isPaused: boolean) {
    queue.isPaused = isPaused
    if (!isPaused) {
      // Jobs held back by the pause start now, not at a moment in the past.
      for (const job of queue.jobs) {
        if (job.startsAt !== undefined && job.status !== 'active') {
          job.startsAt = Math.max(job.startsAt, clock() + PICK_UP_MS)
        }
      }
    }
    return { success: true, message: isPaused ? 'Queue paused' : 'Queue resumed' }
  }

  const retryJobs: Handler = ({ params, body }) => {
    const queue = queueOf(params)
    if (body.jobIds) {
      const selected = queue.jobs.filter(
        (job) => body.jobIds.includes(job.id) && job.status === 'failed'
      )
      for (const job of selected) start(job)
      return { success: selected.length, failed: 0, errors: [] }
    }
    const statuses = body.statuses.includes('all') ? FINISHED_STATUSES : body.statuses
    const retriedByStatus: Record<string, number> = {}
    for (const status of statuses) {
      const selected = queue.jobs.filter((job) => job.status === status)
      for (const job of selected) start(job)
      retriedByStatus[status] = selected.length
    }
    return {
      success: Object.values(retriedByStatus).reduce((sum, count) => sum + count, 0),
      failed: 0,
      errors: [],
      statusesRetried: statuses,
      retriedByStatus,
    }
  }

  function removeWhere(queue: DemoQueue, remove: (job: DemoJob) => boolean) {
    const removed = queue.jobs.filter(remove)
    queue.jobs = queue.jobs.filter((job) => !removed.includes(job))
    return removed
  }

  const purge: Handler = ({ params, body }) => {
    const queue = queueOf(params)
    const all: DemoJobStatus[] = [
      'waiting',
      'active',
      'delayed',
      'completed',
      'failed',
      'paused',
      'prioritized',
    ]
    const statuses: DemoJobStatus[] = body.statuses.includes('all') ? all : body.statuses
    const candidates = queue.jobs.filter((job) => statuses.includes(statusOf(queue, job)))
    const kept = new Set(candidates.slice(0, body.keepMostRecent ?? 0))
    const removedByStatus: Record<string, number> = Object.fromEntries(
      statuses.map((status) => [status, 0])
    )
    for (const job of candidates) if (!kept.has(job)) removedByStatus[statusOf(queue, job)] += 1
    const removed = removeWhere(queue, (job) => candidates.includes(job) && !kept.has(job))
    return {
      success: true,
      queueName: queue.name,
      statusesPurged: statuses,
      keepMostRecent: body.keepMostRecent ?? 0,
      keptMostRecent: kept.size,
      totalRemoved: removed.length,
      removedByStatus,
      removedJobIdsSample: removed.slice(0, 20).map((job) => job.id),
    }
  }

  function deletable(queue: DemoQueue) {
    const { completed: _completed, ...jobCounts } = countsOf(queue)
    const totalJobs = Object.values(jobCounts).reduce((sum, count) => sum + count, 0)
    return { canDelete: totalJobs === 0, totalJobs, jobCounts }
  }

  function deleteQueue(params: string[]) {
    const queue = queueOf(params)
    queuesByConnection.set(
      params[0],
      queuesOf(params[0]).filter((candidate) => candidate !== queue)
    )
    return { success: true, deleted: queue.name, message: 'Queue deleted' }
  }

  const schedulersOf = (connectionId: string) =>
    queuesOf(connectionId).flatMap((queue) => queue.schedulers)

  const listWorkers: Handler = ({ params, query }) => {
    const queues = queuesOf(params[0])
    const workers = queues.flatMap((queue) =>
      queue.workers.map((worker) => ({ ...worker, queueName: queue.name }))
    )
    const { items, total, ...page } = paginate(queues, query, 50)
    return {
      workers,
      queues: items.map((queue) => {
        const { active, waiting } = countsOf(queue)
        return {
          name: queue.name,
          workerCount: queue.workers.length,
          status: queue.isPaused ? ('paused' as const) : ('active' as const),
          jobCounts: { active, waiting },
        }
      }),
      totalWorkers: workers.length,
      totalQueues: total,
      ...page,
    } satisfies ListWorkersResponse
  }

  const listSchedulers: Handler = ({ params }) => {
    const scheduledJobs = schedulersOf(params[0])
    const totalQueues = queuesOf(params[0]).length
    return {
      scheduledJobs,
      total: scheduledJobs.length,
      page: 1,
      pageSize: 50,
      totalQueuesScanned: totalQueues,
      totalQueues,
      hasMore: false,
    } satisfies ListScheduledJobsResponse
  }

  // --- Alerts ---------------------------------------------------------------

  const listEvents = (query: URLSearchParams, connectionId: string | null) => {
    const acknowledged = query.get('acknowledged')
    const offset = Number(query.get('offset')) || 0
    const limit = Number(query.get('limit')) || 20
    return {
      events: events
        .filter(
          (event) =>
            (!connectionId || event.connectionId === connectionId) &&
            (!query.get('status') || event.status === query.get('status')) &&
            (!query.get('queueName') || event.queueName === query.get('queueName')) &&
            (!query.get('alertRuleId') || event.alertRuleId === query.get('alertRuleId')) &&
            (!query.get('jobId') || event.context.jobId === query.get('jobId')) &&
            (acknowledged === null || (event.acknowledgedAt !== null) === (acknowledged === 'true'))
        )
        .slice(offset, offset + limit),
    }
  }

  function eventOf(id: string): AlertEventRecord {
    const event = events.find((candidate) => candidate.id === id)
    if (!event) throw new DemoError(404, 'Event not found')
    return event
  }

  function resolveEvent(id: string) {
    const event = eventOf(id)
    if (event.status === 'resolved') {
      throw new DemoError(409, 'This alert event is already resolved.')
    }
    event.status = 'resolved'
    event.resolvedAt = new Date(clock()).toISOString()
    return { event }
  }

  function acknowledgeEvent(id: string) {
    const event = eventOf(id)
    if (event.status !== 'firing' || event.acknowledgedAt) {
      throw new DemoError(409, 'Only unacknowledged firing events can be acknowledged.')
    }
    event.acknowledgedAt = new Date(clock()).toISOString()
    event.acknowledgedBy = fixtures.user.id
    event.acknowledgedByName = fixtures.user.name
    return { event }
  }

  const alertSummary = () => ({
    connections: fixtures.connections.map((connection) => {
      const open = events.filter(
        (event) => event.connectionId === connection.id && event.status === 'firing'
      )
      const acknowledged = open.filter((event) => event.acknowledgedAt !== null).length
      return {
        connectionId: connection.id,
        connectionName: connection.name,
        open: open.length,
        firing: open.length - acknowledged,
        acknowledged,
        count: open.length,
      }
    }),
  })

  const withState = (rule: AlertRuleRecord): AlertRuleRecord => ({
    ...rule,
    state: !rule.enabled
      ? 'disabled'
      : rule.mutedUntil && new Date(rule.mutedUntil).getTime() > clock()
        ? 'snoozed'
        : 'active',
  })

  function ruleOf(params: string[]): AlertRuleRecord {
    const rule = rules.find((candidate) => candidate.id === params[1])
    if (!rule) throw new DemoError(404, 'Rule not found')
    return rule
  }

  function updateRule(params: string[], change: Partial<AlertRuleRecord>) {
    const rule = Object.assign(ruleOf(params), change, {
      updatedAt: new Date(clock()).toISOString(),
    })
    return { rule: withState(rule) }
  }

  function createRule(connectionId: string, input: AlertRuleMutationInput) {
    const time = new Date(clock()).toISOString()
    const rule: AlertRuleRecord = {
      queueName: null,
      queueFilterMode: null,
      filterQueueNames: [],
      ...input,
      id: `demo-rule-${nextId++}`,
      organizationId: fixtures.organization.id,
      connectionId,
      mutedUntil: null,
      state: 'active',
      createdAt: time,
      updatedAt: time,
    }
    rules.unshift(rule)
    return { rule: withState(rule) }
  }

  // --- Redis keys -----------------------------------------------------------

  const searchKeys: Handler = ({ query }) => {
    const pattern = globToRegExp(query.get('pattern') || '*')
    const found = keys.filter(
      (entry) =>
        pattern.test(entry.key) &&
        !(query.get('excludeBull') === 'true' && entry.key.startsWith('bull:'))
    )
    return {
      keys: found.map(({ value: _value, ...entry }) => entry),
      cursor: '0',
      hasMore: false,
      total: keys.length,
    }
  }

  // The client encodes keys itself, on top of the encoding of the path.
  const keyOf = (param: string) => {
    const key = decodeSafely(param)
    const entry = keys.find((candidate) => candidate.key === key)
    if (!entry) throw new DemoError(404, 'Key not found')
    return entry
  }

  function deleteKey(param: string) {
    const entry = keyOf(param)
    if (entry.key.startsWith('bull:')) {
      throw new DemoError(403, 'Bull-related keys must be managed through their queues.')
    }
    keys.splice(keys.indexOf(entry), 1)
    return { success: true, deleted: entry.key }
  }

  // --- Routes ---------------------------------------------------------------

  const version = {
    ...APP_BUILD_INFO,
    releaseChannel: 'stable',
    update: { required: false, reason: 'up_to_date' },
  }
  // Without accounts there is nobody to sign out, invite or bill, so none of
  // that needs a stand-in here.
  const config = {
    authless: true,
    envConnections: false,
    persistence: 'postgres',
    stateless: false,
    environment: 'production',
    posthog: { enabled: false, key: null, host: '/ingest', uiHost: '' },
    telemetry: {
      enabled: false,
      collectionRequired: false,
      dedupeIdentifiedPosthogEvents: false,
      disclosureUrl: 'https://durabull.io/privacy',
      deployment: 'self_hosted',
      distribution: 'unknown',
    },
    billing: { enabled: false },
    version,
  }

  const routes: Array<[string, Handler]> = [
    ['GET /app/config', () => config],
    ['GET /app/version', () => version],
    ['GET /auth/get-session', () => null],
    [
      'GET /session',
      () => ({ user: fixtures.user, organization: fixtures.organization, session: null }),
    ],
    [
      'GET /connections',
      () => ({
        connections: fixtures.connections.map((connection) => ({
          ...connection,
          enabled: true,
          suspended: false,
        })),
        canManage: true,
      }),
    ],

    ['GET /c/:/queues', listQueues],
    ['GET /c/:/queues/discovery', ({ params }) => discovery(params[0])],
    ['POST /c/:/queues/discovery', ({ params }) => discovery(params[0])],
    [
      'GET /c/:/queues/:',
      ({ params }) => {
        const queue = queueOf(params)
        const { discoveryState: _state, ...item } = listItem(queue)
        return {
          ...item,
          flowControls: {
            globalConcurrency: queue.globalConcurrency,
            globalRateLimit: queue.globalRateLimit,
          },
          scheduledJobsCount: queue.schedulers.length,
          workers: queue.workers,
        } satisfies GetQueueResponse
      },
    ],
    ['DELETE /c/:/queues/:', ({ params }) => deleteQueue(params)],
    ['POST /c/:/queues/:/obliterate', ({ params }) => deleteQueue(params)],
    ['GET /c/:/queues/:/can-delete', ({ params }) => deletable(queueOf(params))],
    ['POST /c/:/queues/:/pause', ({ params }) => setPaused(queueOf(params), true)],
    ['POST /c/:/queues/:/resume', ({ params }) => setPaused(queueOf(params), false)],
    ['GET /c/:/queues/:/flow-controls', ({ params }) => flowControls(queueOf(params))],
    [
      'PUT /c/:/queues/:/flow-controls',
      ({ params, body }) => flowControls(Object.assign(queueOf(params), body)),
    ],
    [
      'POST /c/:/queues/:/flow-controls/clear-rate-limit',
      ({ params }) => flowControls(queueOf(params)),
    ],
    [
      'GET /c/:/queues/:/metrics',
      ({ params, query }) => metricsOf(queueOf(params), windowOf(query)),
    ],
    ['POST /c/:/queues/:/purge', purge],
    [
      'POST /c/:/queues/:/clean',
      ({ params, body }) => {
        const queue = queueOf(params)
        const removed = removeWhere(queue, (job) => statusOf(queue, job) === body.status)
        return { removed: removed.length, removedJobIds: removed.map((job) => job.id) }
      },
    ],

    ['GET /c/:/queues/:/jobs', listJobs],
    [
      'POST /c/:/queues/:/jobs',
      ({ params, body: { name, data, ...options } }) => {
        const job = addJob(queueOf(params), name, data, options)
        return { jobId: job.id, queueName: params[1], jobName: job.name }
      },
    ],
    ['POST /c/:/queues/:/jobs/retry', retryJobs],
    [
      'POST /c/:/queues/:/jobs/remove',
      ({ params, body }) => {
        removeWhere(queueOf(params), (job) => body.jobIds.includes(job.id))
        return { success: body.jobIds.length, failed: 0, errors: [], schedulersRemoved: 0 }
      },
    ],
    [
      'POST /c/:/queues/:/jobs/invoke',
      ({ params, body }) => {
        const queue = queueOf(params)
        const selected = queue.jobs.filter((job) => body.jobIds.includes(job.id))
        for (const job of selected) addJob(queue, job.name, body.jobData ?? job.data, {})
        return { success: selected.length, failed: 0, errors: [] }
      },
    ],
    ['GET /c/:/queues/:/jobs/:', getJob],
    [
      'POST /c/:/queues/:/jobs/:/retry',
      ({ params, body }) => {
        const job = jobOf(params)
        if (job.status !== 'failed') throw new DemoError(409, 'Only failed jobs can be retried')
        if (Object.hasOwn(body, 'data')) job.data = body.data
        start(job)
        return { success: true }
      },
    ],
    [
      'POST /c/:/queues/:/jobs/:/data',
      ({ params, body }) => {
        const job = jobOf(params)
        if (job.status === 'active') {
          throw new DemoError(409, 'Cannot update job data while the job is active.')
        }
        job.data = body.data
        return { success: true, state: statusOf(queueOf(params), job) }
      },
    ],
    ['GET /c/:/queues/:/jobs/:/logs', getLogs],
    [
      'POST /c/:/queues/:/jobs/:/logs/clear',
      ({ params, body }) => {
        const job = jobOf(params)
        const before = job.logs.length
        job.logs = body.keepMostRecent ? job.logs.slice(-body.keepMostRecent) : []
        return { success: true, removed: before - job.logs.length }
      },
    ],
    ['GET /c/:/queues/:/jobs/:/stacktraces', getStacktraces],
    [
      'POST /c/:/queues/:/jobs/:/stacktraces/clear',
      ({ params, body }) => {
        const job = jobOf(params)
        const before = job.stacktrace.length
        job.stacktrace = body.keepMostRecent ? job.stacktrace.slice(-body.keepMostRecent) : []
        const kept = job.stacktrace.length
        return { success: true, removed: before - kept, kept }
      },
    ],
    [
      'GET /c/:/queues/:/jobs/:/dependencies',
      ({ params, query }) => ({
        kind: query.get('kind') ?? 'unprocessed',
        status: jobOf(params).status,
        parent: null,
        counts: { unprocessed: 0, processed: 0, failed: 0, ignored: 0 },
        children: [],
        nextCursor: null,
      }),
    ],

    ['GET /c/:/workers', listWorkers],
    ['GET /c/:/scheduled-jobs', listSchedulers],
    [
      'GET /c/:/scheduled-jobs/queue/:',
      ({ params }) => {
        const { schedulers } = queueOf(params)
        return { scheduledJobs: schedulers, total: schedulers.length }
      },
    ],
    [
      'GET /c/:/scheduled-jobs/queue/:/:',
      ({ params }) => {
        const scheduler = queueOf(params).schedulers.find((item) => item.schedulerId === params[2])
        if (!scheduler) throw new DemoError(404, `Scheduler "${params[2]}" was not found.`)
        return { scheduler }
      },
    ],
    [
      'DELETE /c/:/scheduled-jobs/queue/:/:',
      ({ params }) => {
        const queue = queueOf(params)
        queue.schedulers = queue.schedulers.filter((item) => item.schedulerId !== params[2])
        return { success: true, schedulerId: params[2], message: 'Scheduler removed' }
      },
    ],

    [
      'GET /c/:/metrics',
      ({ params, query }) => {
        const { items, ...page } = paginate(queuesOf(params[0]), query, 25)
        return { metrics: items.map((queue) => metricsOf(queue, windowOf(query))), ...page }
      },
    ],
    [
      'GET /c/:/metrics/redis-health',
      ({ params, query }) => {
        const health = createRedisHealth(clock(), windowOf(query))
        const watched = rules.filter(
          (rule) => rule.connectionId === params[0] && rule.type === 'redis_health' && rule.enabled
        )
        return {
          ...health,
          thresholds: watched.map((rule) => ({
            ruleId: rule.id,
            name: rule.name,
            metric: rule.config.metric,
            threshold: rule.config.threshold,
          })),
        }
      },
    ],

    ['GET /c/:/redis-keys/search', searchKeys],
    ['GET /c/:/redis-keys/value/:', ({ params }) => keyOf(params[1])],
    ['DELETE /c/:/redis-keys/:', ({ params }) => deleteKey(params[1])],

    ['GET /alerts/summary', alertSummary],
    ['GET /alerts/events', ({ query }) => listEvents(query, query.get('connectionId'))],
    ['POST /alerts/events/:/resolve', ({ params }) => resolveEvent(params[0])],
    ['POST /alerts/events/:/acknowledge', ({ params }) => acknowledgeEvent(params[0])],
    [
      'GET /alerts/destinations',
      () => ({
        destinations: fixtures.destinations.map((destination) => ({
          ...destination,
          inUseByRuleCount: rules.filter((rule) =>
            JSON.stringify(rule.notificationChannels).includes(destination.id)
          ).length,
        })),
        canManage: true,
      }),
    ],
    ['GET /alerts/integrations/linear', () => ({ integration: null })],
    [
      'GET /integrations/slack',
      () => ({ configured: false, entitled: true, installation: null, canManage: true }),
    ],
    ['GET /c/:/alerts/events', ({ params, query }) => listEvents(query, params[0])],
    [
      'POST /c/:/alerts/events/resolve-bulk',
      ({ body }) => {
        const resolved = events.filter(
          (event) => body.eventIds.includes(event.id) && event.status === 'firing'
        )
        for (const event of resolved) resolveEvent(event.id)
        return { resolvedCount: resolved.length, events: resolved }
      },
    ],
    ['POST /c/:/alerts/events/:/resolve', ({ params }) => resolveEvent(params[1])],
    ['POST /c/:/alerts/events/:/acknowledge', ({ params }) => acknowledgeEvent(params[1])],
    [
      'GET /c/:/alerts/rules',
      ({ params }) => ({
        rules: rules.filter((rule) => rule.connectionId === params[0]).map(withState),
        destinations: fixtures.destinations.map(({ id, name, type, enabled }) => ({
          id,
          name,
          type,
          enabled,
        })),
      }),
    ],
    ['POST /c/:/alerts/rules', ({ params, body }) => createRule(params[0], body)],
    ['PATCH /c/:/alerts/rules/:', ({ params, body }) => updateRule(params, body)],
    [
      'DELETE /c/:/alerts/rules/:',
      ({ params }) => {
        rules.splice(rules.indexOf(ruleOf(params)), 1)
        return { success: true }
      },
    ],
    [
      'POST /c/:/alerts/rules/:/snooze',
      ({ params, body }) =>
        updateRule(params, {
          mutedUntil: new Date(clock() + body.minutes * MINUTE).toISOString(),
        }),
    ],
    ['DELETE /c/:/alerts/rules/:/snooze', ({ params }) => updateRule(params, { mutedUntil: null })],
  ]
  const table = routes.map(([route, handler]) => {
    const [method, path] = route.split(' ')
    return { method, segments: path.split('/').slice(1), handler }
  })

  /** Answers one request for `/api/…`. Never touches the network. */
  return async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const segments = url.pathname.split('/').slice(2).map(decodeSafely)
    const route = table.find(
      (candidate) =>
        candidate.method === request.method &&
        candidate.segments.length === segments.length &&
        candidate.segments.every((segment, index) => segment === ':' || segment === segments[index])
    )
    if (!route) {
      return request.method === 'GET'
        ? Response.json({ error: 'Not part of the demo' }, { status: 404 })
        : Response.json({ error: DEMO_REFUSAL }, { status: 403 })
    }
    try {
      const text = request.method === 'GET' ? '' : await request.text()
      return Response.json(
        route.handler({
          params: segments.filter((_, index) => route.segments[index] === ':'),
          query: url.searchParams,
          body: text ? JSON.parse(text) : {},
        })
      )
    } catch (error) {
      if (!(error instanceof DemoError)) throw error
      return Response.json({ error: error.message }, { status: error.status })
    }
  }
}

function decodeSafely(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function paginate<T>(items: T[], query: URLSearchParams, defaultSize: number) {
  const page = Number(query.get('page')) || 1
  const pageSize = Number(query.get('pageSize')) || defaultSize
  const start = (page - 1) * pageSize
  return {
    items: items.slice(start, start + pageSize),
    total: items.length,
    page,
    pageSize,
    totalPages: Math.ceil(items.length / pageSize),
    hasMore: start + pageSize < items.length,
  }
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`^${escaped.replaceAll('*', '.*').replaceAll('?', '.')}$`)
}

function createKeys() {
  const entry = (key: string, type: string, value: unknown, ttl = -1, memoryBytes = 256) => ({
    key,
    type,
    ttl,
    memoryBytes,
    value,
  })
  return [
    entry('bull:email:receipts:meta', 'hash', {
      version: 'bullmq:5.0.0',
      'opts.maxLenEvents': 10000,
    }),
    entry('bull:image:resize:meta', 'hash', { version: 'bullmq:5.0.0', concurrency: 4 }),
    entry('cache:product:durabull-shirt', 'string', { price: 24, currency: 'usd' }, 540, 184),
    entry('session:visitor-7', 'hash', { cart: 'cart-7', locale: 'en' }, 1620, 212),
    entry('leaderboard:sellers', 'zset', [
      { member: 'durabull-shirt', score: 312 },
      { member: 'durabull-mug', score: 187 },
    ]),
    entry('feature-flags', 'set', ['new-checkout', 'webp-images'], -1, 144),
  ]
}

function createAlerts(fixtures: ReturnType<typeof createFixtures>, now: number) {
  const iso = (time: number) => new Date(time).toISOString()
  const email = { type: 'destination' as const, destinationId: 'demo-destination' }
  const slack = { type: 'destination' as const, destinationId: 'demo-slack-destination' }
  const { rule, event } = fixtures
  const rules: AlertRuleRecord[] = [
    { ...rule, notificationChannels: [slack, email] },
    {
      ...rule,
      id: 'demo-stalled-rule',
      name: 'Image queue is not moving',
      type: 'queue_stalled',
      filterQueueNames: ['image:resize'],
      config: { stalledMinutes: 10 },
      notificationChannels: [email],
    },
    {
      ...rule,
      id: 'demo-memory-rule',
      name: 'Memory pressure',
      type: 'redis_health',
      queueFilterMode: null,
      filterQueueNames: [],
      config: { metric: 'memory_usage_percent', threshold: 85 },
      notificationChannels: [slack],
    },
  ]
  const delivered = (id: string) => [
    { id, channelType: 'slack' as const, status: 'delivered' as const, target: '#alerts' },
  ]
  const firedAt = now - 12 * MINUTE
  const events: AlertEventRecord[] = [
    {
      ...event,
      firedAt: iso(firedAt),
      notificationSentAt: iso(firedAt + 2000),
      deliveries: delivered('demo-delivery-1'),
    },
    {
      ...event,
      id: 'demo-incident-stalled',
      alertRuleId: 'demo-stalled-rule',
      queueName: 'image:resize',
      type: 'queue_stalled',
      summary: 'No image:resize jobs finished for 10 minutes',
      context: { stalledMinutes: 10 },
      status: 'resolved',
      firedAt: iso(now - 26 * HOUR),
      resolvedAt: iso(now - 25.4 * HOUR),
      acknowledgedAt: iso(now - 25.9 * HOUR),
      acknowledgedBy: fixtures.user.id,
      acknowledgedByName: fixtures.user.name,
    },
    {
      ...event,
      id: 'demo-incident-earlier',
      summary: '5 receipt deliveries failed within 5 minutes',
      context: { failureCount: 5, windowMinutes: 5 },
      status: 'resolved',
      firedAt: iso(now - 74 * HOUR),
      resolvedAt: iso(now - 73.8 * HOUR),
      notificationSentAt: iso(now - 74 * HOUR + 2000),
      deliveries: delivered('demo-delivery-2'),
    },
  ]
  return { rules, events }
}
