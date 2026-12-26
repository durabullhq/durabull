/**
 * The rules about work that does not get done: no workers, a growing backlog, a scheduled job
 * that did not run. Each is a condition that has to hold for a while. This file decides from what
 * `alert-signal-sample.ts` read from Redis; it does no I/O.
 */
import type { AlertRule } from '@durabull/dal'
import { z } from 'zod'
import type { AlertEvaluation, QueueSnapshot } from './alert-evaluator'

const MINUTE_MS = 60_000
/** After a poll that could not tell when a queue was resumed, a run is given this long. */
const SETTLE_MS = 5 * MINUTE_MS
/** Polls in a row that show work being done by workers without a name until names are distrusted. */
const NAMED_TRUST = 3
const MAX_NAMED_SCHEDULES = 5
/** Runs due longer ago than this say nothing about a queue that seems to be abandoned. */
const ABANDONED_MS = 7 * 24 * 60 * MINUTE_MS

const minutes = z.number().int().min(1).max(1440)

export const workersMissingConfigSchema = z.object({
  minWorkers: z.number().int().min(1).max(1000).default(1),
  missingMinutes: minutes,
  onlyWhenWaiting: z.boolean().default(true),
})
export const backlogConfigSchema = z.object({
  minWaiting: z.number().int().min(1).max(10_000_000),
  backlogMinutes: minutes,
})
export const scheduleMissedConfigSchema = z.object({ graceMinutes: minutes })

export type WorkersMissingConfig = z.infer<typeof workersMissingConfigSchema>
export type BacklogConfig = z.infer<typeof backlogConfigSchema>
export type ScheduleMissedConfig = z.infer<typeof scheduleMissedConfigSchema>

export type WorkerListProblem = 'forbidden' | 'unsupported' | 'too_many' | 'failed'

export interface OverdueSchedule {
  id: string
  dueAt: number
  /**
   * `waiting`: the run exists, but no worker has started it. `stopped`: that run is gone or was
   * started, and BullMQ has not planned another, so the schedule will not run again.
   */
  state: 'waiting' | 'stopped'
  /** From when on the grace period counts. */
  lateSince: number
}

export interface QueueSignals {
  /** The earlier of our clock and that of Redis, so that a wrong clock cannot make a run late. */
  at: number
  paused: boolean
  /** Jobs a worker could start now: waiting, prioritized and overdue delayed ones. */
  waiting: number
  /** A job is being processed right now: a worker keeps renewing its lock. */
  working: boolean
  /** How many jobs were ever added to the queue. */
  added: number
  /** Null if no rule asks for it, or none of those that do cares while no job waits. */
  workers: { count: number } | { problem: WorkerListProblem } | null
  /** Null if no rule asks for it. */
  schedules: {
    overdue: OverdueSchedule[]
    /** There were more schedules in the past than one poll looks at. */
    truncated: boolean
    /** Made by an old BullMQ version, so that a finished one looks like a broken one. */
    unclear: number
  } | null
}

/** What the queue's rules need to have read and remembered. */
export interface SignalPlan {
  workers: WorkersMissingConfig[]
  backlogs: BacklogConfig[]
  /** Shortest grace period of the schedule rules. */
  graceMinutes: number | null
}

export interface Condition {
  /** Since when it has held without a break, null if it does not hold. */
  since: number | null
  /** False if it already held when we began to watch, so it may have held for longer. */
  known: boolean
  /** Only set if the latest poll could not tell: the last one that could. */
  lastSeen?: number
}

export interface SignalHistory {
  conditions: Record<string, Condition>
  /** Above zero if the workers of this queue are known to show their name. */
  named: number
  /**
   * Whether anything has happened in this queue since we began to watch. Many a Redis holds queues
   * that were given up with jobs still in them, and nobody wants to hear that they have no workers.
   */
  inUse: boolean
  /** Changes when jobs are added or come due, or leave the queue. */
  activity: number | null
}

const RUNNING = 'run'
const workersKey = (config: WorkersMissingConfig) =>
  `w${config.minWorkers}${config.onlyWhenWaiting ? 'q' : ''}`
const backlogKey = (config: BacklogConfig) => `b${config.minWaiting}`

export function planSignals(rules: AlertRule[]): SignalPlan | undefined {
  const plan: SignalPlan = { workers: [], backlogs: [], graceMinutes: null }
  let needed = false
  for (const rule of rules) {
    const config = rule.config ?? {}
    if (rule.type === 'workers_missing') {
      const parsed = workersMissingConfigSchema.safeParse(config)
      if (parsed.success) plan.workers.push(parsed.data)
      needed ||= parsed.success
    } else if (rule.type === 'backlog') {
      const parsed = backlogConfigSchema.safeParse(config)
      if (parsed.success) plan.backlogs.push(parsed.data)
      needed ||= parsed.success
    } else if (rule.type === 'schedule_missed') {
      const parsed = scheduleMissedConfigSchema.safeParse(config)
      if (!parsed.success) continue
      plan.graceMinutes = Math.min(plan.graceMinutes ?? Infinity, parsed.data.graceMinutes)
      needed = true
    }
  }
  return needed ? plan : undefined
}

/** Null if this poll cannot tell; `restart` if time that has passed must not count either. */
function hasTooFewWorkers(
  config: WorkersMissingConfig,
  signals: QueueSignals,
  { named, inUse }: Pick<SignalHistory, 'named' | 'inUse'>,
  busy: boolean
): boolean | 'restart' | null {
  const { workers, waiting } = signals
  if (config.onlyWhenWaiting && waiting === 0) return false
  if (!workers || 'problem' in workers) return null
  if (workers.count >= config.minWorkers) return false
  if (workers.count === 0) {
    // Workers of other libraries, or behind some proxies, do not show a name.
    if (busy) return 'restart'
    if (!inUse || (named === 0 && waiting === 0)) return null
  }
  return true
}

/** Adds one poll. `previousAt` is the time of the poll before. */
export function advanceSignals(options: {
  previous: SignalHistory | null
  previousAt: number | null
  plan: SignalPlan
  signals: QueueSignals | null | undefined
  /** A job has finished since the poll before. */
  finished: boolean
  now: number
  maxGapMs: number
}): SignalHistory {
  const { previous, previousAt, plan, signals, now, maxGapMs } = options
  const conditions: Record<string, Condition> = {}
  const advance = (key: string, holds: boolean | 'restart' | null) => {
    const before = previous?.conditions[key]
    const seenAt = before ? (before.lastSeen ?? previousAt) : null
    const continued =
      before && seenAt !== null && now >= seenAt && now - seenAt <= maxGapMs ? before : null
    if (holds === 'restart') return
    if (holds === null) {
      if (continued && seenAt !== null) conditions[key] = { ...continued, lastSeen: seenAt }
      return
    }
    conditions[key] = !holds
      ? { since: null, known: true }
      : continued
        ? { since: continued.since ?? now, known: continued.known }
        : { since: now, known: false }
  }

  let named = previous?.named ?? 0
  const busy = options.finished || signals?.working === true
  if (signals?.workers && 'count' in signals.workers) {
    if (signals.workers.count > 0) named = NAMED_TRUST
    // Once is no contradiction: the last worker may have left just after it finished a job.
    else if (busy) named = Math.max(0, named - 1)
  }
  const activity = signals ? signals.added + signals.waiting : (previous?.activity ?? null)
  const inUse =
    previous?.inUse === true ||
    named > 0 ||
    busy ||
    (typeof previous?.activity === 'number' && activity !== previous.activity)
  const known = { named, inUse }
  for (const config of plan.workers) {
    advance(workersKey(config), signals ? hasTooFewWorkers(config, signals, known, busy) : null)
  }
  for (const config of plan.backlogs) {
    advance(backlogKey(config), signals ? signals.waiting >= config.minWaiting : null)
  }
  if (plan.graceMinutes !== null) advance(RUNNING, signals ? !signals.paused : null)
  return { conditions, named, inUse, activity }
}

const NOT_WATCHED_YET = 'Durabull has not watched this queue for the whole time yet.'
const NOT_READ = 'Durabull could not read what this rule needs from Redis.'

const WORKER_LIST_PROBLEMS: Record<WorkerListProblem, string> = {
  forbidden:
    'Workers cannot be checked: the Redis user of this connection may not run CLIENT LIST and INFO.',
  unsupported: 'Workers cannot be checked: this Redis service does not list its clients.',
  too_many:
    'Workers cannot be checked: this Redis server has more than 5,000 clients, too many to list every minute.',
  failed: 'Workers cannot be checked: Redis did not return its list of clients.',
}

function unavailable(summary: string, context: Record<string, unknown>): AlertEvaluation {
  return { triggered: false, available: false, summary, context }
}

function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / MINUTE_MS))
  if (total < 120) return `${total} min`
  if (total < 48 * 60) return `${Math.floor(total / 60)} h`
  return `${Math.floor(total / 1440)} days`
}

const formatTime = (time: number) =>
  `${new Date(time).toISOString().slice(0, 16).replace('T', ' ')} UTC`

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`

/** Fires once the condition has held for its time; stays undecided while that cannot be known. */
function judge(
  condition: Condition | undefined,
  requiredMinutes: number,
  now: number,
  text: { fires: (since: string) => string; undecided: string },
  context: Record<string, unknown>
): AlertEvaluation {
  if (!condition || condition.lastSeen !== undefined) return unavailable(text.undecided, context)
  if (condition.since === null) {
    return { triggered: false, available: true, summary: '', context: { ...context, minutes: 0 } }
  }
  const elapsed = now - condition.since
  const withTime = { ...context, minutes: Math.floor(elapsed / MINUTE_MS) }
  if (elapsed >= requiredMinutes * MINUTE_MS) {
    return {
      triggered: true,
      available: true,
      summary: text.fires(formatDuration(elapsed)),
      context: withTime,
    }
  }
  return condition.known
    ? { triggered: false, available: true, summary: '', context: withTime }
    : unavailable(NOT_WATCHED_YET, withTime)
}

/** workers_missing: "fewer than N workers have been connected for M minutes". */
export function evaluateWorkersMissing(
  config: WorkersMissingConfig,
  { queueName, signals, history }: QueueSnapshot,
  now: number
): AlertEvaluation {
  const workers = signals?.workers
  const count = workers && 'count' in workers ? workers.count : null
  const waiting = signals?.waiting ?? null
  const undecided = !signals
    ? NOT_READ
    : workers && 'problem' in workers
      ? WORKER_LIST_PROBLEMS[workers.problem]
      : !history?.signals?.inUse
        ? 'This queue seems to be unused: nothing has happened in it since the rule started. The rule starts when a job arrives or a worker does something.'
        : 'Jobs are being processed, but no worker shows the name of this queue, so workers cannot be counted.'
  const evaluation = judge(
    history?.signals?.conditions[workersKey(config)],
    config.missingMinutes,
    now,
    {
      fires: (since) =>
        `${queueName} has had ${count === 0 ? 'no worker' : `fewer than ${plural(config.minWorkers, 'worker')}`} for ${since} (${count === 0 ? '' : `${count} connected, `}${plural(waiting ?? 0, 'job')} waiting, threshold: ${config.missingMinutes} min)`,
      undecided,
    },
    { workers: count, waiting, ...config }
  )
  // Nothing waits, so the rule is content. A live test still tells that it could not fire.
  return !evaluation.triggered && workers && 'problem' in workers
    ? { ...evaluation, summary: undecided }
    : evaluation
}

/** backlog: "at least N jobs have been waiting for M minutes". */
export function evaluateBacklog(
  config: BacklogConfig,
  { queueName, signals, history }: QueueSnapshot,
  now: number
): AlertEvaluation {
  const waiting = signals?.waiting ?? null
  return judge(
    history?.signals?.conditions[backlogKey(config)],
    config.backlogMinutes,
    now,
    {
      fires: (since) =>
        `${queueName} has had at least ${plural(config.minWaiting, 'job')} waiting for ${since} (${waiting} now, threshold: ${config.backlogMinutes} min)`,
      undecided: signals ? NOT_WATCHED_YET : NOT_READ,
    },
    { waiting, ...config }
  )
}

/**
 * schedule_missed: "a run of a job scheduler has not started M minutes after it was due". BullMQ
 * stores when each schedule is due next and moves that on when a worker starts the run, so time
 * zones, daylight saving and edited schedules are already accounted for.
 */
export function evaluateScheduleMissed(
  config: ScheduleMissedConfig,
  { queueName, signals, history }: QueueSnapshot,
  now: number
): AlertEvaluation {
  const base = { graceMinutes: config.graceMinutes }
  const running = history?.signals?.conditions[RUNNING]
  if (!signals?.schedules || !running || running.lastSeen !== undefined) {
    return unavailable(NOT_READ, base)
  }
  const { schedules } = signals
  const graceMs = config.graceMinutes * MINUTE_MS
  const overdue = schedules.overdue.filter((item) => signals.at - item.lateSince >= graceMs)
  const late = history.signals?.inUse
    ? overdue
    : overdue.filter((item) => signals.at - item.dueAt < ABANDONED_MS)
  const first = late[0]
  const context = {
    ...base,
    paused: signals.paused,
    missedSchedules: late.length,
    schedulerId: first?.id ?? null,
    dueAt: first ? new Date(first.dueAt).toISOString() : null,
    schedules: late.slice(0, MAX_NAMED_SCHEDULES).map(({ id, dueAt, state }) => ({
      id,
      dueAt: new Date(dueAt).toISOString(),
      state,
    })),
  }
  // A paused queue is not expected to run anything.
  if (running.since === null) return { triggered: false, available: true, summary: '', context }
  if (first) {
    const others = late.length > 1 ? `, and ${late.length - 1} more` : ''
    const summary =
      first.state === 'waiting'
        ? `Scheduled job "${first.id}" in ${queueName} has not started: due ${formatTime(first.dueAt)}, ${formatDuration(signals.at - first.dueAt)} ago (grace: ${config.graceMinutes} min)${others}`
        : `Scheduler "${first.id}" in ${queueName} has no next run planned, so its job no longer runs: last due ${formatTime(first.dueAt)}${others}`
    // Right after the queue was resumed, its workers get the time to catch up.
    const settled = now - running.since >= (running.known ? graceMs : Math.min(graceMs, SETTLE_MS))
    if (settled) return { triggered: true, available: true, summary, context }
    return running.known
      ? { triggered: false, available: true, summary: '', context }
      : unavailable(NOT_WATCHED_YET, context)
  }
  if (overdue.length > 0) {
    return unavailable(
      'This queue seems to be unused: its schedules were due more than 7 days ago, and nothing has happened in it since the rule started.',
      context
    )
  }
  if (schedules.truncated) {
    return unavailable(
      'This queue has more finished schedules than Durabull checks at once. Remove those that no longer run.',
      context
    )
  }
  return {
    triggered: false,
    available: true,
    summary:
      schedules.unclear > 0
        ? `${plural(schedules.unclear, 'schedule')} of an old BullMQ version may have ended or stopped, and cannot be checked.`
        : '',
    context,
  }
}

/** Short, because it is stored on every poll; `lastSeen` is left out unless a poll could not tell. */
export function serializeSignals(history: SignalHistory): Record<string, unknown> {
  const { conditions, named, inUse, activity } = history
  return {
    n: named,
    u: inUse ? 1 : 0,
    a: activity,
    k: Object.fromEntries(
      Object.entries(conditions).map(([key, { since, known, lastSeen }]) => [
        key,
        since === null && lastSeen === undefined
          ? 0
          : [since ?? 0, known ? 1 : 0, ...(lastSeen === undefined ? [] : [lastSeen])],
      ])
    ),
  }
}

export function restoreSignals(value: unknown): SignalHistory | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const { n, u, a, k } = value as Record<string, unknown>
  if (typeof n !== 'number' || typeof k !== 'object' || k === null) return undefined
  const conditions: Record<string, Condition> = {}
  for (const [key, entry] of Object.entries(k)) {
    if (entry === 0) conditions[key] = { since: null, known: true }
    else if (Array.isArray(entry) && entry.every((item) => typeof item === 'number')) {
      const [since, known, lastSeen] = entry
      conditions[key] = {
        since: since || null,
        known: known === 1,
        ...(lastSeen === undefined ? {} : { lastSeen }),
      }
    }
  }
  return { conditions, named: n, inUse: u === 1, activity: typeof a === 'number' ? a : null }
}

const signalsSchema: z.ZodType<QueueSignals> = z.object({
  at: z.number(),
  paused: z.boolean(),
  waiting: z.number(),
  working: z.boolean(),
  added: z.number(),
  workers: z
    .union([
      z.object({ count: z.number() }),
      z.object({ problem: z.enum(['forbidden', 'unsupported', 'too_many', 'failed']) }),
    ])
    .nullable(),
  schedules: z
    .object({
      overdue: z.array(
        z.object({
          id: z.string(),
          dueAt: z.number(),
          state: z.enum(['waiting', 'stopped']),
          lateSince: z.number(),
        })
      ),
      truncated: z.boolean(),
      unclear: z.number(),
    })
    .nullable(),
})

/** For an evaluation that was interrupted and is repeated from the stored sample. */
export function restoreQueueSignals(value: unknown): QueueSignals | null {
  const parsed = signalsSchema.safeParse(value)
  return parsed.success ? parsed.data : null
}
