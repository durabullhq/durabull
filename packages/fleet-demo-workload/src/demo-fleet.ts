import type { Redis, RedisOptions } from 'ioredis'
import {
  COMPLETED_JOB_RETENTION,
  FAILED_JOB_RETENTION,
  JOB_LOG_RETENTION,
  METRICS_MAX_DATA_POINTS,
  QUEUE_CONFIGS,
} from './config'
import { ConnectionRuntime } from './connection-runtime'
import { createSimulatedProcessingError } from './errors'
import type { Logger } from './logger'
import { createPayload, createReturnValue, formatJobLog, getProcessingStages } from './payloads'
import { chance, randomInt, shortId, weightedPick } from './random'
import { StatsTracker } from './stats'
import type { QueueWorkloadConfig, WorkloadConnectionConfig } from './types'

export type { Logger } from './logger'

const MINUTE_MS = 60_000

/** The store as a visitor sees it: a shop with nine queues. */
export const DEMO_CONNECTION = {
  name: 'Commerce Production East',
  environment: 'production',
} as const

export const DEMO_QUEUE_NAMES: readonly string[] = QUEUE_CONFIGS.map((queue) => queue.name)

/** What the demo is about: the payment gateway is failing right now. */
export const DEMO_OUTAGE = { queueName: 'payment-processing', startedMinutesAgo: 7 } as const
/** An earlier one that is over, so that the history has something to show. */
export const DEMO_PAST_OUTAGE = {
  queueName: 'shipment-processing',
  startedMinutesAgo: 316,
  minutes: 22,
} as const

/** Visitors rarely stay longer, and the alert needs the failures to stop before it can recover. */
const OUTAGE_CONTINUES_MS = 6 * MINUTE_MS
/** Enough to see a backlog grow after pausing a queue, and little enough to keep every store small. */
const MAX_BACKLOG = 200

export interface DemoQueueHistory {
  name: string
  /** Jobs that finished in each past minute, newest first. */
  completed: number[]
  failed: number[]
  /** Failed jobs that are still in the store. */
  keptFailures: number
}

/** Every key starts with the prefix, because that is all the store lets an account touch. */
const createConnection = (queuePrefix: string): WorkloadConnectionConfig => ({
  slug: 'prod-east',
  name: DEMO_CONNECTION.name,
  environment: DEMO_CONNECTION.environment,
  url: '',
  urlSource: 'demo',
  throughputMultiplier: 1,
  queuePrefix,
})

/** Workers, producers and schedules for an account whose store `seedDemoStore` has prepared. */
export async function startDemoFleet(
  redis: RedisOptions,
  prefix: string,
  logger: Logger
): Promise<{ stop(): Promise<void> }> {
  const connection = createConnection(prefix)
  const runtime = new ConnectionRuntime(connection, QUEUE_CONFIGS, new StatsTracker(), logger, {
    redis,
    preparedStore: true,
    maxBacklog: MAX_BACKLOG,
    manualRetriesSucceed: true,
    openingIncident: {
      queueName: DEMO_OUTAGE.queueName,
      failureBoost: 0.95,
      reason: 'payment gateway brownout',
      durationMs: OUTAGE_CONTINUES_MS,
    },
  })
  const stop = () => runtime.stop('demo ended', { force: true })
  try {
    await runtime.start()
  } catch (error) {
    await stop()
    throw error
  }
  return { stop }
}

/** Fills an empty store with a day of history, in the form in which BullMQ would have left it. */
export async function seedDemoStore(
  redis: Redis,
  prefix: string,
  now = Date.now()
): Promise<DemoQueueHistory[]> {
  const connection = createConnection(prefix)
  const pipeline = redis.pipeline()
  const history = QUEUE_CONFIGS.map((queue) => {
    const series = createSeries(queue)
    const base = `${prefix}:${queue.name}`
    writeMetrics(pipeline, `${base}:metrics:completed`, series.completed, now)
    writeMetrics(pipeline, `${base}:metrics:failed`, series.failed, now)
    for (const at of finishTimes(series.completed, COMPLETED_JOB_RETENTION, now)) {
      writeFinishedJob(pipeline, connection, queue, at, false)
    }
    const failures = finishTimes(series.failed, FAILED_JOB_RETENTION, now)
    for (const at of failures) writeFinishedJob(pipeline, connection, queue, at, true)
    return { name: queue.name, ...series, keptFailures: failures.length }
  })
  const results = (await pipeline.exec()) ?? []
  const failure = results.find(([error]) => error)?.[0]
  if (failure) throw failure
  return history
}

function createSeries(queue: QueueWorkloadConfig): { completed: number[]; failed: number[] } {
  const perMinute = MINUTE_MS / queue.baseIntervalMs
  const completed: number[] = []
  const failed: number[] = []
  for (let minutesAgo = 0; minutesAgo < METRICS_MAX_DATA_POINTS; minutesAgo += 1) {
    // Quieter half a day ago than now, whatever the visitor's time zone is.
    const wave = 0.75 + 0.25 * Math.cos((minutesAgo / 1440) * 2 * Math.PI)
    const jobs = Math.max(0, Math.round(perMinute * wave * (0.7 + Math.random() * 0.8)))
    const failures = countFailures(queue, minutesAgo, jobs)
    completed.push(Math.max(0, jobs - failures))
    failed.push(failures)
  }
  return { completed, failed }
}

function countFailures(queue: QueueWorkloadConfig, minutesAgo: number, jobs: number): number {
  if (queue.name === DEMO_OUTAGE.queueName && minutesAgo < DEMO_OUTAGE.startedMinutesAgo) {
    return Math.max(2, Math.round(jobs * 0.4))
  }
  const ago = DEMO_PAST_OUTAGE.startedMinutesAgo - minutesAgo
  if (queue.name === DEMO_PAST_OUTAGE.queueName && ago >= 0 && ago < DEMO_PAST_OUTAGE.minutes) {
    return Math.round(jobs * 0.45)
  }
  return chance(queue.baseFailureRate * 0.12) ? 1 : 0
}

/** When the newest jobs of a series finished, newest first. */
function finishTimes(series: number[], limit: number, now: number): number[] {
  const times: number[] = []
  for (let minutesAgo = 0; minutesAgo < series.length && times.length < limit; minutesAgo += 1) {
    const count = Math.min(series[minutesAgo] ?? 0, limit - times.length)
    for (let index = 0; index < count; index += 1) {
      times.push(Math.round(now - (minutesAgo + (index + 1) / (count + 1)) * MINUTE_MS))
    }
  }
  return times
}

type Pipeline = ReturnType<Redis['pipeline']>

/** BullMQ keeps closed minutes in the list, newest first, and counts the current one in the hash. */
function writeMetrics(pipeline: Pipeline, key: string, series: number[], now: number): void {
  const total = series.reduce((sum, count) => sum + count, 0)
  pipeline.hset(key, { count: total, prevCount: total, prevTS: now })
  pipeline.rpush(`${key}:data`, ...series)
}

function writeFinishedJob(
  pipeline: Pipeline,
  connection: WorkloadConnectionConfig,
  queue: QueueWorkloadConfig,
  finishedOn: number,
  hasFailed: boolean
): void {
  const jobName = weightedPick(queue.jobTypes).name
  const durationMs = randomInt(queue.processingMs.min, queue.processingMs.max)
  // Failed jobs have been through all attempts, each after a longer wait.
  const retriesMs = hasFailed ? 2_000 * (2 ** (queue.attempts - 1) - 1) : 0
  const processedOn = finishedOn - durationMs
  const createdOn = processedOn - retriesMs - randomInt(40, 2_500)
  const attempts = hasFailed ? queue.attempts : 1
  const id = `${connection.slug}-${queue.name}-${shortId()}`
  const base = `${connection.queuePrefix}:${queue.name}`
  const key = `${base}:${id}`

  const payload = createPayload({ connection, queueName: queue.name, jobName })
  const trace = payload.trace as { traceId: string; producedAt: string }
  trace.producedAt = new Date(createdOn).toISOString()
  const { traceId } = trace
  const createError = (attempt: number) =>
    createSimulatedProcessingError({
      queueName: queue.name,
      jobName,
      traceId,
      connectionSlug: connection.slug,
      attempt,
    })

  const job: Record<string, string | number> = {
    name: jobName,
    data: JSON.stringify(payload),
    opts: JSON.stringify({
      attempts: queue.attempts,
      backoff: { type: 'exponential', delay: 2_000 },
      removeOnComplete: { count: COMPLETED_JOB_RETENTION },
      removeOnFail: { count: FAILED_JOB_RETENTION },
      stackTraceLimit: 5,
      kl: JOB_LOG_RETENTION,
      jobId: id,
    }),
    timestamp: createdOn,
    delay: 0,
    priority: 0,
    processedOn,
    finishedOn,
    ats: attempts,
    atm: attempts,
  }
  const logs = [
    formatJobLog('INFO', 'Job picked up by worker', { traceId, attempt: attempts }, processedOn),
    ...getProcessingStages(queue.name).map((stage, index, stages) =>
      formatJobLog(
        'DEBUG',
        stage,
        { traceId },
        processedOn + Math.round((durationMs * (index + 1)) / (stages.length + 1))
      )
    ),
  ]

  if (hasFailed) {
    const errors = Array.from({ length: attempts }, (_, index) => createError(index + 1))
    const error = errors[errors.length - 1] as Error
    job.failedReason = error.message
    job.stacktrace = JSON.stringify(errors.map(({ stack }) => stack))
    logs.push(formatJobLog('ERROR', error.message, { traceId, attempt: attempts }, finishedOn))
  } else {
    job.returnvalue = JSON.stringify({
      ...createReturnValue({ queueName: queue.name, jobName, durationMs, traceId }),
      processedAt: new Date(finishedOn).toISOString(),
    })
    logs.push(
      formatJobLog('INFO', 'Job completed successfully', { traceId, durationMs }, finishedOn)
    )
  }

  pipeline.hset(key, job)
  pipeline.rpush(`${key}:logs`, ...logs.slice(-JOB_LOG_RETENTION))
  pipeline.zadd(`${base}:${hasFailed ? 'failed' : 'completed'}`, finishedOn, id)
}
