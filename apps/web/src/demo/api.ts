/**
 * The API the demo talks to: it answers the dashboard's own requests from data
 * held in this browser tab. Changes last until the page is reloaded.
 */
import type { AlertEventRecord, AlertRuleMutationInput, AlertRuleRecord } from '@/hooks/use-alerts'
import type {
  FailedJobGroupsResponse,
  GetJobResponse,
  GetQueueResponse,
  ListQueuesResponse,
  ListScheduledJobsResponse,
  ListWorkersResponse,
  QueueFlowControlsResponse,
  RetryFailedJobGroupResponse,
} from '@/hooks/use-queues'
import { APP_BUILD_INFO } from '@/lib/app-version'
import type { SuggestedAlertFacts } from '@/lib/suggested-alerts'
import {
  BULLMQ_VERSION,
  createFixtures,
  createQueueHistory,
  createQueueMetrics,
  createRedisHealth,
  DAY,
  DEMO_CONNECTION_ID,
  DEMO_STAGING_ID,
  HOUR,
  MAX_EVENTS,
  MINUTE,
} from './fixtures'
import {
  createDemoQueues,
  createNextRun,
  type DemoJob,
  type DemoJobStatus,
  type DemoQueue,
  type DemoScheduler,
  nextRunId,
  PICK_UP_MS,
} from './queues'

/** A rule about Redis itself does not name queues. */
const WHOLE_REDIS = { queueName: null, queueFilterMode: null, filterQueueNames: [] }

export const DEMO_REFUSAL =
  'Not available in the demo, which runs on made-up data in your browser. Connect your own Redis to do this.'

/** How long a job runs once a worker has it. */
const RUN_MS = 2500
/** How many jobs one worker runs at the same time. */
const WORKER_CONCURRENCY = 5
const READY_STATUSES: DemoJobStatus[] = ['waiting', 'prioritized']
const FINISHED_STATUSES: DemoJobStatus[] = ['completed', 'failed']
const ALL_STATUSES: DemoJobStatus[] = [
  'waiting',
  'active',
  'delayed',
  'completed',
  'failed',
  'paused',
  'prioritized',
]
/** The order in which the API lists jobs of every state. */
const LIST_ORDER: DemoJobStatus[] = [
  'waiting',
  'active',
  'completed',
  'failed',
  'delayed',
  'paused',
  'prioritized',
]
const DEFAULT_WINDOW_MINUTES = 6 * 60
const DEFAULT_PRIORITIES = [1, 2, 5, 10, 20, 50]

class DemoError extends Error {
  readonly body: object
  constructor(
    readonly status: number,
    message: string,
    details: object = {}
  ) {
    super(message)
    this.body = { error: message, ...details }
  }
}

interface DemoRequest {
  params: string[]
  query: URLSearchParams
  // biome-ignore lint/suspicious/noExplicitAny: bodies come from the dashboard's own typed client
  body: any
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
  const keysByConnection = new Map([
    [DEMO_CONNECTION_ID, createKeys(createdAt)],
    [DEMO_STAGING_ID, createKeys(createdAt).slice(1)],
  ])
  const scannedAt = new Map<string, number>()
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
    if (!queue) {
      throw new DemoError(404, `There is no queue named "${params[1]}" in the demo.`, {
        code: 'queue_not_found',
      })
    }
    return queue
  }

  function jobOf(params: string[]): DemoJob {
    const job = queueOf(params).jobs.find((candidate) => candidate.id === params[2])
    if (!job) throw new DemoError(404, 'Job not found')
    return job
  }

  /** Moves jobs along by the time that has passed, as the workers would have. */
  function settle(queue: DemoQueue) {
    const now = clock()
    // Runs of a scheduler are added while this goes on, and are visited too.
    for (const job of queue.jobs) {
      if (job.startsAt === undefined) continue
      if (job.status === 'delayed' && now >= job.startsAt - PICK_UP_MS) {
        enqueue(job, job.startsAt - PICK_UP_MS)
      }
      if (job.status !== 'active') {
        if (now < job.startsAt || queue.isPaused || job.status === 'delayed') continue
        makeRoom(queue, job.startsAt)
        pickUp(job, job.startsAt)
        planNextRun(queue, job)
      }
      if (now >= job.startsAt + RUN_MS) {
        finish(queue, job, job.startsAt + RUN_MS)
        refill(queue, job.startsAt + RUN_MS)
        job.startsAt = undefined
      }
    }
    queue.jobs = queue.jobs.filter((job) => !job.isGone)
  }

  /** Puts a job in line for a worker. Any delay is over. */
  function enqueue(job: DemoJob, at: number, status?: DemoJobStatus) {
    job.status = status ?? (job.priority > 0 ? 'prioritized' : 'waiting')
    job.delay = 0
    job.queuedAt = at
    job.startsAt = at + PICK_UP_MS
  }

  function pickUp(job: DemoJob, at: number) {
    job.status = 'active'
    job.processedOn = at
    job.logs = [...job.logs, `Attempt ${job.attemptsMade + 1}: picked up by worker`]
  }

  function finish(queue: DemoQueue, job: DemoJob, at: number) {
    job.status = 'completed'
    job.finishedOn = at
    job.attemptsMade += 1
    job.progress = 100
    job.returnvalue = { ok: true }
    job.logs = [...job.logs, `Attempt ${job.attemptsMade}: done`]
    queue.finished.push(at)
    const { removeOnComplete } = job.opts
    if (removeOnComplete === true || removeOnComplete === 0) {
      job.isGone = true
    } else if (typeof removeOnComplete === 'number') {
      for (const old of inState(queue, 'completed').slice(removeOnComplete)) old.isGone = true
    }
  }

  const runningIn = (queue: DemoQueue) => inState(queue, 'active').reverse()

  /** A queue at its global concurrency starts a job only when another is done. */
  function makeRoom(queue: DemoQueue, at: number) {
    const running = runningIn(queue)
    const limit = queue.globalConcurrency ?? Number.POSITIVE_INFINITY
    for (const job of running.slice(0, Math.max(0, running.length - limit + 1))) {
      finish(queue, job, at)
      job.startsAt = undefined
    }
  }

  function refill(queue: DemoQueue, at: number) {
    if (queue.globalConcurrency === null || queue.isPaused) return
    if (runningIn(queue).length >= queue.globalConcurrency) return
    const next = inState(queue, 'waiting')
      .filter((job) => job.startsAt === undefined)
      .at(-1)
    if (next) pickUp(next, at)
  }

  /** BullMQ plans the next run of a scheduler when a worker starts this one. */
  function planNextRun(queue: DemoQueue, job: DemoJob) {
    const scheduler = queue.schedulers.find((item) => nextRunId(item) === job.id)
    if (!scheduler) return
    // The patterns in the demo are all daily.
    scheduler.nextRun += scheduler.every ?? DAY
    scheduler.iterationCount += 1
    queue.jobs.push(createNextRun(scheduler, job.processedOn ?? clock()))
  }

  /** Starts many jobs as fast as the workers can take them, not all at once. */
  function spread(queue: DemoQueue, jobs: DemoJob[]) {
    const slots = Math.min(
      queue.workers.length * WORKER_CONCURRENCY,
      queue.globalConcurrency ?? Number.POSITIVE_INFINITY
    )
    for (const [index, job] of jobs.entries()) {
      job.startsAt = clock() + PICK_UP_MS + Math.floor(index / slots) * RUN_MS
    }
  }

  function retryAll(queue: DemoQueue, jobs: DemoJob[]) {
    for (const job of jobs) retry(job)
    spread(queue, jobs)
  }

  /** A retry goes to the waiting list, whatever priority the job had. */
  function retry(job: DemoJob) {
    enqueue(job, clock(), 'waiting')
    job.failedReason = undefined
    job.processedOn = undefined
    job.finishedOn = undefined
    job.returnvalue = null
  }

  const addJob: Handler = ({ params, body }) => {
    const queue = queueOf(params)
    // The same options the real API passes on to BullMQ.
    const opts = {
      attempts: body.attempts > 1 ? body.attempts : 0,
      ...(body.delay > 0 && { delay: body.delay }),
      ...(body.priority > 0 && { priority: body.priority }),
      ...(body.backoff !== undefined && { backoff: body.backoff }),
      ...(body.removeOnComplete !== undefined && { removeOnComplete: body.removeOnComplete }),
      ...(body.removeOnFail !== undefined && { removeOnFail: body.removeOnFail }),
    }
    const now = clock()
    const job: DemoJob = {
      id: `demo-${nextId++}`,
      name: body.name,
      status: 'waiting',
      data: body.data,
      opts,
      progress: 0,
      attemptsMade: 0,
      maxAttempts: opts.attempts,
      timestamp: now,
      delay: 0,
      priority: opts.priority ?? 0,
      returnvalue: null,
      stacktrace: [],
      logs: [],
      queuedAt: now,
    }
    enqueue(job, now)
    if (opts.delay) {
      job.status = 'delayed'
      job.delay = opts.delay
      job.startsAt = now + opts.delay + PICK_UP_MS
    }
    queue.jobs.push(job)
    return { jobId: job.id, queueName: queue.name, jobName: job.name }
  }

  /** BullMQ reports the waiting jobs of a paused queue as paused. */
  const statusOf = (queue: DemoQueue, job: DemoJob): DemoJobStatus =>
    queue.isPaused && job.status === 'waiting' ? 'paused' : job.status

  /** The jobs of one state in the order BullMQ returns them: the latest first. */
  function inState(queue: DemoQueue, status: DemoJobStatus): DemoJob[] {
    const rank = (job: DemoJob) => {
      if (status === 'completed' || status === 'failed') return job.finishedOn ?? 0
      if (status === 'active') return job.processedOn ?? 0
      if (status === 'delayed') return job.timestamp + job.delay
      return job.queuedAt
    }
    return queue.jobs
      .filter((job) => !job.isGone && statusOf(queue, job) === status)
      .sort((a, b) => (status === 'prioritized' && b.priority - a.priority) || rank(b) - rank(a))
  }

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

  const summary = (job: DemoJob) => ({
    id: job.id,
    name: job.name,
    // Asked for one job, BullMQ says waiting even while its queue is paused.
    status: job.status as GetJobResponse['status'],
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
    const completedAt = scannedAt.get(connectionId) ?? fixtures.discovery.completedAt
    return {
      ...fixtures.discovery,
      startedAt: completedAt,
      completedAt,
      indexed: { ...indexed, lastDiscoveredAt: completedAt },
    }
  }

  function scan(connectionId: string) {
    queuesOf(connectionId)
    scannedAt.set(connectionId, clock())
    return Response.json(discovery(connectionId), { status: 202 })
  }

  const listQueues: Handler = ({ params, query }) => {
    const all = queuesOf(params[0]).map(listItem)
    const search = query.get('search')?.trim().toLowerCase() ?? ''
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
    const { items, ...page } = paginate(filtered, query)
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
    const status = query.get('status') as DemoJobStatus | null
    const name = query.get('name')?.toLowerCase()
    const jobId = query.get('jobId')?.trim()
    const data = query.get('data')?.trim().toLowerCase()
    const matches = (job: DemoJob) =>
      (!name || job.name.toLowerCase().includes(name)) &&
      (!data ||
        JSON.stringify(job.data ?? {})
          .toLowerCase()
          .includes(data))
    // Waiting takes in the jobs that a pause holds back.
    const states: DemoJobStatus[] =
      status === 'waiting' ? ['waiting', 'paused'] : status ? [status] : LIST_ORDER
    const lists = states.map((state) => inState(queue, state))
    const all = lists.flat()
    const exact = jobId && queue.jobs.find((job) => job.id === jobId)
    if (name || jobId || data) {
      const found = all.filter(
        (job) =>
          matches(job) &&
          (exact ? job === exact : !jobId || job.id.toLowerCase().includes(jobId.toLowerCase()))
      )
      return {
        jobs: found.map(summary),
        total: found.length,
        page: 1,
        cursor: '0',
        nextCursor: null,
        hasMore: false,
        pageSize: found.length,
        totalPages: 1,
      }
    }
    const page = Number(query.get('page')) || 1
    const pageSize = Math.min(Number(query.get('pageSize')) || 20, 100)
    const from = Number(query.get('cursor') ?? (page - 1) * pageSize) || 0
    const hasMore = from + pageSize < all.length
    return {
      // As with BullMQ, a page takes this range from every state.
      jobs: lists.flatMap((list) => list.slice(from, from + pageSize)).map(summary),
      total: all.length,
      page,
      cursor: String(from),
      nextCursor: hasMore ? String(from + pageSize) : null,
      hasMore,
      pageSize,
      totalPages: Math.ceil(all.length / pageSize),
    }
  }

  const getJob: Handler = ({ params }) => {
    const job = jobOf(params)
    return {
      ...summary(job),
      failedReason: job.failedReason ?? '',
      opts: job.opts as GetJobResponse['opts'],
      returnvalue: job.returnvalue as GetJobResponse['returnvalue'],
      stacktraceCount: job.stacktrace.length,
      logsCount: 0,
      parentKey: undefined,
    } satisfies GetJobResponse
  }

  const getLogs: Handler = ({ params, query }) => {
    // The log of a job that is gone is empty, not an error.
    const logs = queueOf(params).jobs.find((job) => job.id === params[2])?.logs ?? []
    if (query.has('start')) {
      const start = Number(query.get('start'))
      const end = start + 100
      return {
        logs: logs.slice(start, end),
        count: logs.length,
        start,
        hasMore: end < logs.length,
      }
    }
    const { items, total, ...page } = paginate(logs, query)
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
    return paginate(newestFirst, query)
  }

  /** Failures move into the past as the page stays open. */
  function failuresOf(queue: DemoQueue) {
    const elapsedMinutes = Math.floor(clock() / MINUTE) - Math.floor(createdAt / MINUTE)
    return (minutesAgo: number) =>
      minutesAgo < elapsedMinutes ? 0 : queue.failuresAt(minutesAgo - elapsedMinutes)
  }

  /** No worker finishes the usual jobs during a pause. Jobs run on this page count as well. */
  function completionsOf(queue: DemoQueue) {
    return (usual: number, timestamp: number) => {
      const paused = queue.pauses.some(({ from, to }) => from <= timestamp && timestamp < to)
      const own = queue.finished.filter(
        (time) => time >= timestamp && time < timestamp + MINUTE
      ).length
      return (paused ? 0 : usual) + own
    }
  }

  const historyOf = (queues: DemoQueue[], query: URLSearchParams) =>
    createQueueHistory({
      now: clock(),
      windowMinutes: Number(query.get('windowMinutes')) || 60,
      compare: query.get('compare') === 'true',
      queues: queues.map((queue) => ({
        rate: queue.rate,
        counts: { ...countsOf(queue), waitingChildren: 0 },
        failuresAt: failuresOf(queue),
        adjustCompleted: completionsOf(queue),
        pauses: queue.pauses,
      })),
    })

  /** The reasons in the demo hold no ids, so equal text is the same cause. */
  const listFailedGroups: Handler = ({ params }) => {
    const failed = queueOf(params)
      .jobs.filter((job) => job.status === 'failed')
      .sort((a, b) => (b.finishedOn ?? 0) - (a.finishedOn ?? 0))
    const groups = new Map<string, FailedJobGroupsResponse['groups'][number]>()
    for (const job of failed) {
      const reason = job.failedReason ?? null
      const id = JSON.stringify([job.name, reason])
      const failedAt = job.finishedOn ?? job.timestamp
      const group = groups.get(id)
      if (group) {
        group.count += 1
        group.firstSeen = failedAt
        group.failures.push(job.id)
        continue
      }
      groups.set(id, {
        id,
        jobName: job.name,
        pattern: reason,
        count: 1,
        firstSeen: failedAt,
        lastSeen: failedAt,
        example: { jobId: job.id, reason },
        failures: [job.id],
      })
    }
    return {
      groups: [...groups.values()].sort((a, b) => b.count - a.count),
      rest: { groups: 0, jobs: 0 },
      examined: failed.length,
      total: failed.length,
      limited: false,
    } satisfies FailedJobGroupsResponse
  }

  const retryFailedGroup: Handler = ({ params, body }) => {
    const queue = queueOf(params)
    const selected = queue.jobs.filter(
      (job) => body.failures.includes(job.id) && job.status === 'failed'
    )
    retryAll(queue, selected)
    return {
      requested: body.failures.length,
      retried: selected.length,
      skipped: body.failures.length - selected.length,
      failed: 0,
      unconfirmed: 0,
      remaining: 0,
      errors: [],
    } satisfies RetryFailedJobGroupResponse
  }

  function metricsOf(
    queue: DemoQueue,
    query: URLSearchParams,
    range: { start?: number; end?: number; windowMinutes?: number } = {}
  ) {
    const now = clock()
    const priorities = query.get('priorities')?.split(',').map(Number) ?? DEFAULT_PRIORITIES
    const prioritized = inState(queue, 'prioritized')
    const window = Number(query.get('windowMinutes'))
    return createQueueMetrics({
      queueName: queue.name,
      now,
      openedAt: createdAt,
      windowMinutes: window || null,
      end: window ? undefined : DEFAULT_WINDOW_MINUTES - 1,
      ...range,
      rate: queue.rate,
      failuresAt: failuresOf(queue),
      adjustCompleted: completionsOf(queue),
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
      priorities: {
        sampled: priorities,
        counts: Object.fromEntries(
          priorities.map((priority) => [
            priority,
            prioritized.filter((job) => job.priority === priority).length,
          ])
        ),
      },
      includePrometheus: ['1', 'true'].includes(query.get('includePrometheus') ?? ''),
    })
  }

  /** `start` and `end` count minutes back from now; -1 is the oldest one kept. */
  const queueMetrics: Handler = ({ params, query }) => {
    const queue = queueOf(params)
    const start = query.get('start')
    const end = query.get('end')
    if (start === null && end === null) return metricsOf(queue, query)
    const range = { start: Number(start ?? 0), end: Number(end ?? -1) }
    if (range.start < 0) {
      throw new DemoError(400, '`start` must be greater than or equal to 0')
    }
    if (range.end !== -1 && range.end < range.start) {
      throw new DemoError(400, '`end` must be -1 or greater than or equal to `start`')
    }
    return metricsOf(queue, query, range)
  }

  const listMetrics: Handler = ({ params, query }) => {
    const { items, ...page } = paginate(queuesOf(params[0]), query)
    const range = query.has('windowMinutes') ? {} : { windowMinutes: DEFAULT_WINDOW_MINUTES }
    const metrics = items.map((queue) => metricsOf(queue, query, range))
    if (query.get('detailed') === '1') return { metrics, ...page }
    return {
      metrics: metrics.map(({ range, series, priorities: _, prometheus: __, ...rest }) => ({
        ...rest,
        window: range,
        totals: series.totals,
      })),
      ...page,
    }
  }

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

  /** A limit that is left out stays as it is; `null` removes it. */
  const setFlowControls: Handler = ({ params, body }) => {
    const queue = queueOf(params)
    const { globalConcurrency, globalRateLimit } = body
    if (globalConcurrency !== undefined) queue.globalConcurrency = globalConcurrency
    if (globalRateLimit !== undefined) queue.globalRateLimit = globalRateLimit
    return flowControls(queue)
  }

  function setPaused(queue: DemoQueue, isPaused: boolean) {
    const now = clock()
    if (isPaused && !queue.isPaused) {
      queue.pauses.push({ from: now, to: Number.POSITIVE_INFINITY })
    }
    if (!isPaused && queue.isPaused) {
      queue.pauses[queue.pauses.length - 1].to = now
      // Jobs held back by the pause start now, not at a moment in the past.
      const held = queue.jobs
        .filter((job) => job.startsAt !== undefined && READY_STATUSES.includes(job.status))
        .sort((a, b) => a.queuedAt - b.queuedAt)
      spread(queue, held)
    }
    queue.isPaused = isPaused
    return { success: true }
  }

  const retryJobs: Handler = ({ params, body }) => {
    const queue = queueOf(params)
    if (body.jobIds) {
      const selected = queue.jobs.filter(
        (job) => body.jobIds.includes(job.id) && job.status === 'failed'
      )
      retryAll(queue, selected)
      return { success: selected.length, failed: 0, errors: [] }
    }
    const statuses = body.statuses.includes('all')
      ? FINISHED_STATUSES
      : [...new Set<DemoJobStatus>(body.statuses)]
    const retriedByStatus: Record<string, number> = {}
    const selected: DemoJob[] = []
    for (const status of statuses) {
      const jobs = inState(queue, status)
      selected.push(...jobs)
      retriedByStatus[status] = jobs.length
    }
    retryAll(queue, selected)
    return {
      success: selected.length,
      failed: 0,
      errors: [],
      statusesRetried: statuses,
      retriedByStatus,
    }
  }

  const isNextRun = (queue: DemoQueue, job: DemoJob) =>
    queue.schedulers.some((scheduler) => nextRunId(scheduler) === job.id)

  /** Why BullMQ would refuse to remove a job, or null when it would not. */
  function removalError(queue: DemoQueue, job: DemoJob): string | null {
    if (job.status === 'active') {
      return `Error: Job ${job.id} could not be removed because it is locked by another worker`
    }
    if (isNextRun(queue, job)) {
      return `Error: Job ${job.id} belongs to a job scheduler and cannot be removed directly. removeJob`
    }
    return null
  }

  function drop(queue: DemoQueue, jobs: DemoJob[]) {
    const dropped = new Set(jobs)
    queue.jobs = queue.jobs.filter((job) => !dropped.has(job))
  }

  function removeScheduler(queue: DemoQueue, schedulerId: string) {
    const scheduler = queue.schedulers.find((item) => item.schedulerId === schedulerId)
    if (!scheduler) return
    drop(
      queue,
      queue.jobs.filter((job) => job.id === nextRunId(scheduler) && job.status === 'delayed')
    )
    queue.schedulers = queue.schedulers.filter((item) => item !== scheduler)
  }

  const removeJobs: Handler = ({ params, body }) => {
    const queue = queueOf(params)
    const errors: Array<{ jobId: string; error: string }> = []
    let schedulersRemoved = 0
    for (const jobId of body.jobIds as string[]) {
      const schedulerId = jobId.startsWith('repeat:') ? jobId.split(':').slice(1, -1).join(':') : ''
      if (body.removeScheduler && schedulerId) {
        removeScheduler(queue, schedulerId)
        schedulersRemoved += 1
        continue
      }
      // A job that is already gone counts as removed.
      const job = queue.jobs.find((candidate) => candidate.id === jobId)
      const error = job ? removalError(queue, job) : null
      if (error) {
        errors.push({
          jobId,
          error: schedulerId
            ? 'This job belongs to an active scheduler and cannot be removed directly. Use "Remove Job & Stop Scheduler" to remove both.'
            : error,
        })
      } else if (job) {
        drop(queue, [job])
      }
    }
    return Response.json(
      {
        success: body.jobIds.length - errors.length,
        failed: errors.length,
        errors,
        schedulersRemoved: schedulersRemoved || undefined,
      },
      { status: errors.length > 0 ? 409 : 200 }
    )
  }

  const promoteJobs: Handler = ({ params, body }) => {
    const delayed = queueOf(params).jobs.filter(
      (job) => body.jobIds.includes(job.id) && job.status === 'delayed'
    )
    for (const job of delayed) {
      if (body.jobData !== undefined) job.data = body.jobData
      enqueue(job, clock())
    }
    return { success: delayed.length, failed: 0, errors: [] }
  }

  const clean: Handler = ({ params, body }) => {
    const queue = queueOf(params)
    if (!ALL_STATUSES.includes(body.status)) {
      throw new DemoError(400, `Invalid status: ${body.status}`)
    }
    const before = clock() - (body.gracePeriod ?? 0)
    const removed = inState(queue, body.status)
      .reverse()
      .filter(
        (job) =>
          !removalError(queue, job) &&
          (job.finishedOn ?? job.processedOn ?? job.timestamp) <= before
      )
      .slice(0, body.limit ?? 1000)
    drop(queue, removed)
    return { removed: removed.length, removedJobIds: removed.map((job) => job.id) }
  }

  const recencyOf = (job: DemoJob) =>
    Math.max(job.timestamp, job.processedOn ?? 0, job.finishedOn ?? 0)

  const purge: Handler = ({ params, body }) => {
    const queue = queueOf(params)
    if (body.confirmName !== queue.name) {
      throw new DemoError(400, 'Queue name confirmation does not match', { canPurge: false })
    }
    const statuses: DemoJobStatus[] = body.statuses.includes('all')
      ? ALL_STATUSES
      : [...new Set<DemoJobStatus>(body.statuses)]
    const keepMostRecent: number = body.keepMostRecent ?? 0
    const kept = new Set(
      statuses
        .flatMap((status) => inState(queue, status))
        .sort((a, b) => recencyOf(b) - recencyOf(a) || b.id.localeCompare(a.id))
        .slice(0, keepMostRecent)
    )
    const removed: DemoJob[] = []
    const removedByStatus: Record<string, number> = {}
    for (const status of statuses) {
      removedByStatus[status] = 0
      for (const job of inState(queue, status)) {
        if (kept.has(job)) continue
        const error = removalError(queue, job)
        // Without a number to keep, BullMQ passes over what it cannot remove.
        if (error && keepMostRecent === 0) continue
        if (error) {
          throw new DemoError(409, `Failed to remove ${status} job "${job.id}": ${error}`, {
            status,
            canPurge: true,
          })
        }
        drop(queue, [job])
        removed.push(job)
        removedByStatus[status] += 1
      }
    }
    return {
      success: true,
      queueName: queue.name,
      statusesPurged: statuses,
      keepMostRecent,
      keptMostRecent: kept.size,
      totalRemoved: removed.length,
      removedByStatus,
      removedJobIdsSample: removed.slice(0, 100).map((job) => job.id),
    }
  }

  function deletable(queue: DemoQueue) {
    const { completed: _completed, ...jobCounts } = countsOf(queue)
    const totalJobs = Object.values(jobCounts).reduce((sum, count) => sum + count, 0)
    return { canDelete: totalJobs === 0, totalJobs, jobCounts }
  }

  /** Takes everything of the queue along: jobs, schedulers, limits and its keys. */
  function obliterate(params: string[]) {
    const queue = queueOf(params)
    queuesByConnection.set(
      params[0],
      queuesOf(params[0]).filter((candidate) => candidate !== queue)
    )
    return { success: true }
  }

  const deleteQueue: Handler = ({ params, body }) => {
    const queue = queueOf(params)
    if (body.confirmName !== queue.name) {
      throw new DemoError(400, 'Queue name confirmation does not match', { canDelete: false })
    }
    const { canDelete, totalJobs, jobCounts } = deletable(queue)
    if (!canDelete) {
      throw new DemoError(
        400,
        `Cannot delete queue with ${totalJobs} jobs. Remove all jobs first.`,
        { canDelete, jobCounts }
      )
    }
    return { ...obliterate(params), deleted: queue.name }
  }

  const listWorkers: Handler = ({ params, query }) => {
    const queues = queuesOf(params[0])
    const { items, total, ...page } = paginate(queues, query)
    const workers = items.flatMap((queue) =>
      queue.workers.map((worker) => ({ ...worker, queueName: queue.name }))
    )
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

  /** Failures are counted by job name, as the real API does. */
  function describeScheduler(queue: DemoQueue, scheduler: DemoScheduler) {
    const failed = inState(queue, 'failed').filter((job) => job.name === scheduler.jobName)
    return {
      ...scheduler,
      recentFailedCount: failed.length,
      lastFailedAt: failed[0]?.finishedOn,
    }
  }

  const schedulersOf = (queue: DemoQueue) =>
    queue.schedulers.map((scheduler) => describeScheduler(queue, scheduler))

  const listSchedulers: Handler = ({ params, query }) => {
    const { items, total, page, pageSize, hasMore } = paginate(queuesOf(params[0]), query)
    const scheduledJobs = items.flatMap(schedulersOf)
    return {
      scheduledJobs,
      total: scheduledJobs.length,
      page,
      pageSize,
      totalQueuesScanned: items.length,
      totalQueues: total,
      hasMore,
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

  /** On a connection's own routes, the event of another connection is not found. */
  function eventOf(id: string, connectionId?: string): AlertEventRecord {
    const event = events.find((candidate) => candidate.id === id)
    if (!event || (connectionId && event.connectionId !== connectionId)) {
      throw new DemoError(404, 'Event not found')
    }
    return event
  }

  function close(event: AlertEventRecord) {
    event.status = 'resolved'
    event.resolvedAt = new Date(clock()).toISOString()
  }

  function resolveEvent(event: AlertEventRecord) {
    if (event.status === 'resolved') {
      throw new DemoError(409, 'This alert event is already resolved.')
    }
    close(event)
    return { event }
  }

  function acknowledgeEvent(event: AlertEventRecord) {
    if (event.status !== 'firing' || event.acknowledgedAt) {
      throw new DemoError(409, 'Only unacknowledged firing events can be acknowledged.')
    }
    event.acknowledgedAt = new Date(clock()).toISOString()
    event.acknowledgedBy = fixtures.user.id
    event.acknowledgedByName = fixtures.user.name
    return { event }
  }

  /** Like the real summary, it leaves out connections without an open alert. */
  const alertSummary = () => ({
    connections: fixtures.connections.flatMap(({ id }) => {
      const open = events.filter((event) => event.connectionId === id && event.status === 'firing')
      if (open.length === 0) return []
      const acknowledged = open.filter((event) => event.acknowledgedAt !== null).length
      return {
        connectionId: id,
        firing: open.length - acknowledged,
        acknowledged,
        open: open.length,
        count: open.length,
      }
    }),
  })

  const isSnoozed = (rule: AlertRuleRecord) =>
    !!rule.mutedUntil && new Date(rule.mutedUntil).getTime() > clock()

  const withState = (rule: AlertRuleRecord): AlertRuleRecord => ({
    ...rule,
    state: !rule.enabled ? 'disabled' : isSnoozed(rule) ? 'snoozed' : 'active',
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

  function closeIncidentsOf(rule: AlertRuleRecord) {
    for (const event of events) {
      if (event.alertRuleId === rule.id && event.status === 'firing') close(event)
    }
  }

  /** A rule that is turned off, or watches something else, closes its incidents. */
  const editRule: Handler = ({ params, body }) => {
    const rule = ruleOf(params)
    const change: Partial<AlertRuleRecord> = { ...body }
    const next = { ...rule, ...change }
    const metricChanged = next.type === 'redis_health' && rule.config.metric !== next.config.metric
    const scopeChanged = (
      ['type', 'queueName', 'queueFilterMode', 'filterQueueNames'] as const
    ).some(
      (field) =>
        change[field] !== undefined && JSON.stringify(change[field]) !== JSON.stringify(rule[field])
    )
    if (next.type === 'redis_health') Object.assign(change, WHOLE_REDIS)
    if (change.enabled === false || scopeChanged || metricChanged) closeIncidentsOf(rule)
    return updateRule(params, change)
  }

  function deleteRule(params: string[]) {
    const rule = ruleOf(params)
    closeIncidentsOf(rule)
    rules.splice(rules.indexOf(rule), 1)
    return Response.json({ success: true, deletionPending: true }, { status: 202 })
  }

  /** What the suggested alerts of a connection without rules are built from. */
  function suggestionFacts(connectionId: string) {
    const queues = queuesOf(connectionId)
    const hourAgo = clock() - HOUR
    const failures = queues.map((queue) =>
      queue.jobs
        .filter((job) => job.status === 'failed' && (job.finishedOn ?? 0) >= hourAgo)
        .map((job) => job.finishedOn ?? 0)
    )
    const tenMinutesFrom = (times: number[], start: number) =>
      times.filter((time) => time >= start && time < start + 10 * MINUTE).length
    const waiting = queues.filter((queue) => !queue.isPaused).map((queue) => countsOf(queue))
    return {
      hasSchedules: queues.some((queue) => queue.schedulers.length > 0),
      mostWaiting: Math.max(0, ...waiting.map((counts) => counts.waiting + counts.prioritized)),
      mostFailuresLastHour: Math.max(0, ...failures.map((times) => times.length)),
      mostFailuresTenMinutes: Math.max(
        0,
        ...failures.flatMap((times) => times.map((start) => tenMinutesFrom(times, start)))
      ),
      failuresEstimated: false,
      failuresUnclear: false,
      problem: null,
    } satisfies SuggestedAlertFacts
  }

  function createRule(
    connectionId: string,
    { onlyIfMissing, ...input }: AlertRuleMutationInput & { onlyIfMissing?: boolean }
  ) {
    const existing = rules.find(
      (rule) =>
        rule.connectionId === connectionId &&
        rule.type === input.type &&
        rule.queueFilterMode === (input.queueFilterMode ?? null) &&
        String(rule.filterQueueNames) === String(input.filterQueueNames ?? [])
    )
    if (onlyIfMissing && existing) return { rule: withState(existing), created: false }
    const time = new Date(clock()).toISOString()
    const rule: AlertRuleRecord = {
      ...WHOLE_REDIS,
      ...input,
      ...(input.type === 'redis_health' && WHOLE_REDIS),
      id: `demo-rule-${nextId++}`,
      organizationId: fixtures.organization.id,
      connectionId,
      mutedUntil: null,
      state: 'active',
      createdAt: time,
      updatedAt: time,
    }
    rules.push(rule)
    return Response.json({ rule: withState(rule), created: true }, { status: 201 })
  }

  const usesDestination = (rule: AlertRuleRecord, id: string) =>
    rule.notificationChannels.some(
      (channel) => 'destinationId' in channel && channel.destinationId === id
    )

  const listRules: Handler = ({ params }) => {
    const own = rules.filter((rule) => rule.connectionId === params[0])
    return {
      rules: own.map((rule) => ({ ...withState(rule), suspended: false })),
      destinations: fixtures.destinations
        .filter(({ id }) => own.some((rule) => usesDestination(rule, id)))
        .map(({ id, name, type, enabled }) => ({ id, name, type, enabled, suspended: false })),
    }
  }

  // --- Redis keys -----------------------------------------------------------

  const isBullKey = (key: string) => key.startsWith('bull:') || key.startsWith('bullmq:')

  /** The keys of one Redis, with the settings BullMQ keeps for each queue. */
  function keysOf(connectionId: string): DemoKey[] {
    const settings = queuesOf(connectionId).map((queue) =>
      createKey(`bull:${queue.name}:meta`, 'hash', {
        version: BULLMQ_VERSION,
        'opts.maxLenEvents': MAX_EVENTS,
        ...(queue.isPaused && { paused: 1 }),
        ...(queue.globalConcurrency !== null && { concurrency: queue.globalConcurrency }),
        ...(queue.globalRateLimit && {
          max: queue.globalRateLimit.max,
          duration: queue.globalRateLimit.durationMs,
        }),
      })
    )
    const own = keysByConnection.get(connectionId) ?? []
    return [...settings, ...own.filter((entry) => (entry.expiresAt ?? Infinity) > clock())]
  }

  const describeKey = ({ key, type, memoryBytes, expiresAt }: DemoKey) => ({
    key,
    type,
    ttl: expiresAt === undefined ? -1 : Math.ceil((expiresAt - clock()) / 1000),
    memoryBytes,
  })

  const searchKeys: Handler = ({ params, query }) => {
    const pattern = globToRegExp(query.get('pattern') || '*')
    const keys = keysOf(params[0])
    const found = keys.filter(
      ({ key }) => pattern.test(key) && !(query.get('excludeBull') === 'true' && isBullKey(key))
    )
    return { keys: found.map(describeKey), cursor: '0', hasMore: false, total: keys.length }
  }

  // The client encodes keys itself, on top of the encoding of the path.
  const getKey: Handler = ({ params }) => {
    const entry = keysOf(params[0]).find(({ key }) => key === decodeSafely(params[1]))
    if (!entry) throw new DemoError(404, 'Key not found')
    const { type, value } = entry
    const length = type === 'string' ? undefined : Object.keys(value as object).length
    return { ...describeKey(entry), value, length }
  }

  const deleteKey: Handler = ({ params }) => {
    const key = decodeSafely(params[1])
    if (isBullKey(key)) {
      throw new DemoError(403, 'Cannot delete BullMQ keys', {
        message:
          'Bull-related keys must be managed through their respective queues. Use Durabull to manage jobs and queue data.',
      })
    }
    const kept = keysOf(params[0]).filter((entry) => !isBullKey(entry.key) && entry.key !== key)
    const deleted = keysOf(params[0]).some((entry) => entry.key === key) ? 1 : 0
    keysByConnection.set(params[0], kept)
    return { success: deleted > 0, deleted }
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
    email: { enabled: true },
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
          unreachable: null,
        })),
        canManage: true,
        canOperate: true,
      }),
    ],

    ['GET /c/:/queues', listQueues],
    ['GET /c/:/queues/discovery', ({ params }) => discovery(params[0])],
    ['POST /c/:/queues/discovery', ({ params }) => scan(params[0])],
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
    ['DELETE /c/:/queues/:', deleteQueue],
    ['POST /c/:/queues/:/obliterate', ({ params }) => obliterate(params)],
    ['GET /c/:/queues/:/can-delete', ({ params }) => deletable(queueOf(params))],
    ['POST /c/:/queues/:/pause', ({ params }) => setPaused(queueOf(params), true)],
    ['POST /c/:/queues/:/resume', ({ params }) => setPaused(queueOf(params), false)],
    ['GET /c/:/queues/:/flow-controls', ({ params }) => flowControls(queueOf(params))],
    ['PUT /c/:/queues/:/flow-controls', setFlowControls],
    [
      'POST /c/:/queues/:/flow-controls/clear-rate-limit',
      ({ params }) => flowControls(queueOf(params)),
    ],
    ['GET /c/:/queues/:/metrics', queueMetrics],
    ['GET /c/:/queues/:/history', ({ params, query }) => historyOf([queueOf(params)], query)],
    ['GET /c/:/queues/:/failed-groups', listFailedGroups],
    ['POST /c/:/queues/:/failed-groups/retry', retryFailedGroup],
    ['POST /c/:/queues/:/purge', purge],
    ['POST /c/:/queues/:/clean', clean],

    ['GET /c/:/queues/:/jobs', listJobs],
    ['POST /c/:/queues/:/jobs', addJob],
    ['POST /c/:/queues/:/jobs/retry', retryJobs],
    ['POST /c/:/queues/:/jobs/remove', removeJobs],
    ['POST /c/:/queues/:/jobs/invoke', promoteJobs],
    ['GET /c/:/queues/:/jobs/:', getJob],
    [
      'POST /c/:/queues/:/jobs/:/retry',
      ({ params, body }) => {
        const job = jobOf(params)
        if (job.status !== 'failed') {
          throw new DemoError(409, 'Only failed jobs can be retried', { state: job.status })
        }
        if (Object.hasOwn(body, 'data')) job.data = body.data
        retry(job)
        return { success: true }
      },
    ],
    [
      'POST /c/:/queues/:/jobs/:/data',
      ({ params, body }) => {
        const job = jobOf(params)
        if (job.status === 'active') {
          throw new DemoError(
            409,
            'Cannot update job data while the job is active. A worker is currently processing this job with the old payload, so the update would not take effect. Wait for the attempt to finish.',
            { state: job.status }
          )
        }
        job.data = body.data
        return { success: true, state: job.status }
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
        const scheduledJobs = schedulersOf(queueOf(params))
        return { scheduledJobs, total: scheduledJobs.length }
      },
    ],
    [
      'GET /c/:/scheduled-jobs/queue/:/:',
      ({ params }) => {
        const scheduler = schedulersOf(queueOf(params)).find(
          (item) => item.schedulerId === params[2]
        )
        if (!scheduler) throw new DemoError(404, `Scheduler "${params[2]}" was not found.`)
        return { scheduler }
      },
    ],
    [
      'DELETE /c/:/scheduled-jobs/queue/:/:',
      ({ params }) => {
        removeScheduler(queueOf(params), params[2])
        return { success: true }
      },
    ],

    ['GET /c/:/metrics', listMetrics],
    [
      'GET /c/:/metrics/queue-history',
      ({ params, query }) => historyOf(queuesOf(params[0]), query),
    ],
    [
      'GET /c/:/metrics/redis-health',
      ({ params, query }) => {
        queuesOf(params[0])
        const window = Number(query.get('windowMinutes')) || 24 * 60
        const health = createRedisHealth(clock(), window, params[0] === DEMO_STAGING_ID ? 0.3 : 1)
        const watched = rules.filter(
          (rule) =>
            rule.connectionId === params[0] &&
            rule.type === 'redis_health' &&
            rule.enabled &&
            !isSnoozed(rule)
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
    ['GET /c/:/redis-keys/value/:', getKey],
    ['DELETE /c/:/redis-keys/:', deleteKey],

    ['GET /alerts/summary', alertSummary],
    ['GET /alerts/events', ({ query }) => listEvents(query, query.get('connectionId'))],
    ['POST /alerts/events/:/resolve', ({ params }) => resolveEvent(eventOf(params[0]))],
    ['POST /alerts/events/:/acknowledge', ({ params }) => acknowledgeEvent(eventOf(params[0]))],
    [
      'GET /alerts/destinations',
      ({ query }) => ({
        destinations: fixtures.destinations
          .filter(({ type }) => !query.get('type') || type === query.get('type'))
          .map((destination) => ({
            ...destination,
            suspended: false,
            inUseByRuleCount: rules.filter((rule) => usesDestination(rule, destination.id)).length,
          })),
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
      ({ params, body }) => {
        const resolved = events.filter(
          (event) =>
            event.connectionId === params[0] &&
            body.eventIds.includes(event.id) &&
            event.status === 'firing'
        )
        for (const event of resolved) close(event)
        return { resolvedCount: resolved.length, events: resolved }
      },
    ],
    [
      'POST /c/:/alerts/events/:/resolve',
      ({ params }) => resolveEvent(eventOf(params[1], params[0])),
    ],
    [
      'POST /c/:/alerts/events/:/acknowledge',
      ({ params }) => acknowledgeEvent(eventOf(params[1], params[0])),
    ],
    ['GET /c/:/alerts/suggestions', ({ params }) => suggestionFacts(params[0])],
    ['GET /c/:/alerts/rules', listRules],
    ['POST /c/:/alerts/rules', ({ params, body }) => createRule(params[0], body)],
    ['PATCH /c/:/alerts/rules/:', editRule],
    ['DELETE /c/:/alerts/rules/:', ({ params }) => deleteRule(params)],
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
      const answer = route.handler({
        params: segments.filter((_, index) => route.segments[index] === ':'),
        query: url.searchParams,
        body: text ? JSON.parse(text) : {},
      })
      return answer instanceof Response ? answer : Response.json(answer)
    } catch (error) {
      if (!(error instanceof DemoError)) throw error
      return Response.json(error.body, { status: error.status })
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

function paginate<T>(items: T[], query: URLSearchParams) {
  const page = Number(query.get('page')) || 1
  const pageSize = Math.min(Number(query.get('pageSize')) || 50, 100)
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

interface DemoKey {
  key: string
  type: string
  value: unknown
  memoryBytes: number
  expiresAt?: number
}

const createKey = (key: string, type: string, value: unknown, memoryBytes = 256): DemoKey => ({
  key,
  type,
  value,
  memoryBytes,
})

/** Every connection gets its own list, so a change stays on that connection. */
function createKeys(now: number): DemoKey[] {
  const shirt = { price: 24, currency: 'usd' }
  const session = { cart: 'cart-7', locale: 'en' }
  const sellers = [
    { member: 'durabull-shirt', score: 312 },
    { member: 'durabull-mug', score: 187 },
  ]
  return [
    createKey('leaderboard:sellers', 'zset', sellers),
    {
      ...createKey('cache:product:durabull-shirt', 'string', shirt, 184),
      expiresAt: now + 9 * MINUTE,
    },
    { ...createKey('session:visitor-7', 'hash', session, 212), expiresAt: now + 27 * MINUTE },
    createKey('feature-flags', 'set', ['new-checkout', 'webp-images'], 144),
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
