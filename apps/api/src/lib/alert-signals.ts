/**
 * The rules about work that does not get done: no workers, a growing backlog, a scheduled job
 * that did not run. Each is a condition that has to hold for a while. This file decides from what
 * `alert-signal-sample.ts` read from Redis; it does no I/O.
 */

import { createHash } from 'node:crypto'
import type { AlertRule } from '@durabull/dal'
import { z } from 'zod'
import type { AlertEvaluation, QueueSnapshot } from './alert-evaluator'

const MINUTE_MS = 60_000
/** After a poll that could not tell when a queue was resumed, a run is given this long. */
const SETTLE_MS = 5 * MINUTE_MS
/** Polls in a row that show work being done by workers without a name until names are distrusted. */
const NAMED_TRUST = 3
const MAX_NAMED_SCHEDULES = 5
const DAY_MS = 24 * 60 * MINUTE_MS
/** Extra messages one rule and queue may send within the rule's cooldown, or an hour if longer. */
const MAX_EXTRA_ANNOUNCEMENTS = 3
const MIN_EXTRA_PERIOD_MS = 60 * MINUTE_MS
/** Schedules due at about the same time may go late in different polls, and share a message. */
const MIN_EXTRA_GAP_MS = 5 * MINUTE_MS
const MAX_REMEMBERED_SCHEDULES = 500
const HASH_LENGTH = 8
const MAX_FOLLOWED_SCHEDULES = 50
const MAX_STORED_SCHEDULES = 20
/** A rate limit that ends this much later than before is a new one. */
const LIMIT_TOLERANCE_MS = 2_000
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
  /** The ID was cut or cleaned, so Redis does not know it like this. */
  altered?: boolean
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
  /** When the current rate limit period ends, by the clock of Redis. Zero without one. */
  limitedUntil: number
  /** Null if no rule asks for it, or none of those that do cares while no job waits. */
  workers: { count: number } | { problem: WorkerListProblem } | null
  /** Null if no rule asks for it. */
  schedules: {
    overdue: OverdueSchedule[]
    /** How many older ones were left out of a stored sample. */
    omitted?: number
    /** There were more schedules in the past than one poll looks at. */
    truncated: boolean
    /** Without a next run, and nobody can tell whether they have ended or are broken. */
    unclear: number
  } | null
}

/** Why the signals could not be read. */
export interface SignalsError {
  /** For users to read. */
  reason: string
  /** The Redis user lacks a permission, so waiting does not help. */
  isRefused: boolean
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
  added: number | null
  /** Null if the last poll did not count every kind of waiting job. */
  waiting: number | null
  limitedUntil: number | null
  /** A job was started since a worker last showed its name, so there is one that does not. */
  hidden: boolean
  /** The last list of clients showed a worker of this queue. */
  shown: boolean
  /** When workers were last counted, and why that failed if it did. */
  listed: { at: number; problem: WorkerListProblem | null } | null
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
  { named, inUse, hidden }: Pick<SignalHistory, 'named' | 'inUse' | 'hidden'>,
  busy: boolean
): boolean | 'restart' | null {
  const { workers, waiting } = signals
  if (config.onlyWhenWaiting && waiting === 0) return false
  if (!workers || 'problem' in workers) return null
  if (workers.count >= config.minWorkers) return false
  if (workers.count === 0) {
    // Workers of other libraries, or behind some proxies, do not show a name.
    if (busy) return 'restart'
    // A worker that waits for the limit to end starts nothing. If it hides its name (BullMQ cannot
    // set one with a space, for example), nobody can tell it from a missing one.
    if (signals.limitedUntil > 0 && (named === 0 || hidden)) return 'restart'
    if (!inUse) return null
    // Workers without a name may be there again, with nothing to do.
    if (named === 0 && waiting === 0) return 'restart'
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
  // The first job of each period sets the limit, so a later end shows that a worker started one.
  const newLimit =
    signals != null &&
    typeof previous?.limitedUntil === 'number' &&
    signals.limitedUntil > previous.limitedUntil + LIMIT_TOLERANCE_MS
  const busy = options.finished || signals?.working === true || newLimit
  let hidden = previous?.hidden === true
  let shown = previous?.shown === true
  if (signals?.workers && 'count' in signals.workers) {
    if (signals.workers.count > 0) {
      named = NAMED_TRUST
      hidden = false
    }
    // Once is no contradiction: the last worker may have left just after it finished a job.
    else if (busy) named = Math.max(0, named - 1)
    // A worker that was still there last time may have started the job and died.
    if (signals.workers.count === 0 && newLimit && !previous?.shown) hidden = true
    shown = signals.workers.count > 0
  }
  const added = signals?.added ?? previous?.added ?? null
  // Overdue jobs are only counted for these rules, and none are while the queue is paused.
  const countsWaiting = plan.workers.length + plan.backlogs.length > 0
  const before = countsWaiting ? (previous?.waiting ?? null) : null
  const waiting = countsWaiting && signals && !signals.paused ? signals.waiting : before
  const grew = (now: number | null, last: number | null | undefined) =>
    now !== null && typeof last === 'number' && now > last
  const inUse =
    previous?.inUse === true ||
    named > 0 ||
    busy ||
    // Only more jobs count: cleaning up an abandoned queue does not bring it back to life.
    grew(added, previous?.added) ||
    grew(waiting, before)
  const known = { named, inUse, hidden }
  for (const config of plan.workers) {
    advance(workersKey(config), signals ? hasTooFewWorkers(config, signals, known, busy) : null)
  }
  for (const config of plan.backlogs) {
    advance(backlogKey(config), signals ? signals.waiting >= config.minWaiting : null)
  }
  if (plan.graceMinutes !== null) advance(RUNNING, signals ? !signals.paused : null)
  const listed = signals?.workers
    ? { at: now, problem: 'problem' in signals.workers ? signals.workers.problem : null }
    : plan.workers.length > 0
      ? (previous?.listed ?? null)
      : null
  const limitedUntil = signals?.limitedUntil ?? previous?.limitedUntil ?? null
  return { conditions, named, inUse, added, waiting, limitedUntil, hidden, shown, listed }
}

const NOT_WATCHED_YET = 'Durabull has not watched this queue for the whole time yet.'
const NOT_READ = 'Durabull could not read what this rule needs from Redis.'

export const WORKER_LIST_PROBLEMS: Record<WorkerListProblem, string> = {
  forbidden:
    'Workers cannot be checked: the Redis user of this connection may not run CLIENT LIST and INFO.',
  unsupported: 'Workers cannot be checked: this Redis service does not list its clients.',
  too_many:
    'Workers cannot be checked: this Redis server has more than 2,000 clients, too many to list every minute. Use a Backlog rule instead.',
  failed: 'Workers cannot be checked: Redis did not return its list of clients.',
}

export const isWorkerListProblem = (value: unknown): value is WorkerListProblem =>
  typeof value === 'string' && Object.hasOwn(WORKER_LIST_PROBLEMS, value)

function unavailable(summary: string, context: Record<string, unknown>): AlertEvaluation {
  return { triggered: false, available: false, summary, context }
}

function unread(
  error: SignalsError | undefined,
  context: Record<string, unknown>
): AlertEvaluation {
  const evaluation = unavailable(error ? `${NOT_READ} ${error.reason}` : NOT_READ, context)
  return error?.isRefused ? { ...evaluation, needsSetup: true } : evaluation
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
  { queueName, signals, signalsError, history }: QueueSnapshot,
  now: number
): AlertEvaluation {
  if (!signals) return unread(signalsError, { workers: null, waiting: null, ...config })
  const { workers } = signals
  const count = workers && 'count' in workers ? workers.count : null
  const { waiting } = signals
  const undecided =
    workers && 'problem' in workers
      ? WORKER_LIST_PROBLEMS[workers.problem]
      : !history?.signals?.inUse
        ? 'This queue seems to be unused: nothing has happened in it since the rule started. The rule starts when a job arrives or a worker does something.'
        : signals.limitedUntil > 0 && !signals.working
          ? 'The queue is rate limited, and no worker shows the name of this queue, so a worker that waits cannot be told from a missing one.'
          : signals.waiting === 0 && !signals.working
            ? 'No job waits and no worker shows the name of this queue, so idle workers cannot be told from missing ones.'
            : 'Jobs are being processed, but no worker shows the name of this queue, so workers cannot be counted.'
  const evaluation = judge(
    history?.signals?.conditions[workersKey(config)],
    config.missingMinutes,
    now,
    {
      fires: (since) =>
        `${queueName} has had ${count === 0 ? 'no worker' : `fewer than ${plural(config.minWorkers, 'worker')}`} for ${since} (${count === 0 ? '' : `${count} connected, `}${plural(waiting, 'job')} waiting, threshold: ${config.missingMinutes} min)`,
      undecided,
    },
    { workers: count, waiting, ...config }
  )
  if (evaluation.triggered || !workers) return evaluation
  if ('problem' in workers) {
    const needsSetup = evaluation.available === false && workers.problem !== 'failed'
    // Nothing waits, so the rule is content. A live test still tells that it could not fire.
    return { ...evaluation, summary: undecided, ...(needsSetup ? { needsSetup } : {}) }
  }
  // Someone works here who has not shown a name for a long time, or never did.
  const isNameless = count === 0 && signals.working && history?.signals?.named === 0
  return evaluation.available === false && isNameless
    ? { ...evaluation, needsSetup: true }
    : evaluation
}

/** backlog: "at least N jobs have been waiting for M minutes". */
export function evaluateBacklog(
  config: BacklogConfig,
  { queueName, signals, signalsError, history }: QueueSnapshot,
  now: number
): AlertEvaluation {
  if (!signals) return unread(signalsError, { waiting: null, ...config })
  const { waiting } = signals
  return judge(
    history?.signals?.conditions[backlogKey(config)],
    config.backlogMinutes,
    now,
    {
      fires: (since) =>
        `${queueName} has had at least ${plural(config.minWaiting, 'job')} waiting for ${since} (${waiting} now, threshold: ${config.backlogMinutes} min)`,
      undecided: NOT_WATCHED_YET,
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
  { queueName, signals, signalsError, history }: QueueSnapshot,
  now: number
): AlertEvaluation {
  const base = { graceMinutes: config.graceMinutes }
  if (!signals) return unread(signalsError, base)
  const running = history?.signals?.conditions[RUNNING]
  if (!signals.schedules || !running || running.lastSeen !== undefined) {
    return unavailable(NOT_READ, base)
  }
  const { schedules } = signals
  const graceMs = config.graceMinutes * MINUTE_MS
  const overdue = schedules.overdue.filter((item) => signals.at - item.lateSince >= graceMs)
  const late = overdue
    .filter((item) => history.signals?.inUse || signals.at - item.dueAt < ABANDONED_MS)
    .sort((a, b) => b.lateSince - a.lateSince)
  // Those left out are older than the last one, so they are late if all others are.
  const lateCount =
    late.length + (late.length === schedules.overdue.length ? (schedules.omitted ?? 0) : 0)
  const first = late[0]
  const context = {
    ...base,
    paused: signals.paused,
    missedSchedules: lateCount,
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
    const others = lateCount > 1 ? `, and ${lateCount - 1} more` : ''
    const summary =
      first.state === 'waiting'
        ? `Scheduled job "${first.id}" in ${queueName} has not started: due ${formatTime(first.dueAt)}, ${formatDuration(signals.at - first.dueAt)} ago (grace: ${config.graceMinutes} min)${others}`
        : `Scheduler "${first.id}" in ${queueName} has no next run planned, so its job no longer runs: last due ${formatTime(first.dueAt)}${others}`
    // Right after the queue was resumed, its workers get the time to catch up.
    const settled = now - running.since >= (running.known ? graceMs : Math.min(graceMs, SETTLE_MS))
    if (settled) {
      const missed = { until: signals.at - graceMs, total: lateCount, late }
      return { triggered: true, available: true, summary, context, missed }
    }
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
    const summary =
      'This queue has more finished schedules than Durabull checks at once. Remove those that no longer run.'
    return { ...unavailable(summary, context), needsSetup: true }
  }
  // Those left out of a stored sample are older, and may be late enough for this rule.
  if (schedules.omitted) return unavailable(NOT_READ, context)
  return {
    triggered: false,
    available: true,
    summary:
      schedules.unclear > 0
        ? `${plural(schedules.unclear, 'schedule')} without a next run may have ended or stopped. Durabull cannot tell, so this rule does not alert on ${schedules.unclear === 1 ? 'it' : 'them'}.`
        : '',
    context,
  }
}

/** Every run that has been late by the time of an incident is part of it, named or not. */
export interface MissedRuns {
  /** Runs that are late since then or longer. */
  until: number
  /** With those that were left out of a stored sample. */
  total: number
  /** Newest first. */
  late: OverdueSchedule[]
}

/** What an incident about missed schedules has told, kept in its context. */
export interface Announcement {
  at: number
  until: number
  /** When schedules were news within the last day, and their hashes in one string. Newest first. */
  recent: Array<[at: number, hashes: string]>
  /**
   * Late schedules that are looked at while the incident is open, even if so many newer ones have
   * ended that a poll does not get to them. Without this, the incident could never end.
   */
  follow: string[]
  /**
   * Those in `follow` that have no next run, as `dueAt:id`. Only their last run shows that they have
   * not simply ended, and BullMQ may remove it while the incident is open.
   */
  stopped?: string[]
  /** Not all late schedules are in `follow`, so its recovery does not mean that all is well. */
  followsSome?: boolean
  /** Extra messages since `since`, see MAX_EXTRA_ANNOUNCEMENTS. */
  extra: { since: number; count: number }
}

const announcementSchema: z.ZodType<Announcement> = z.object({
  at: z.number(),
  until: z.number(),
  recent: z.array(z.tuple([z.number(), z.string()])),
  follow: z.array(z.string()),
  stopped: z.array(z.string()).optional(),
  followsSome: z.boolean().optional(),
  extra: z.object({ since: z.number(), count: z.number() }),
})

/**
 * One schedule that never runs again must not hide the next one that misses its run. `isNews` says
 * whether a schedule went late that the last incident could not tell about. A schedule is news
 * only once a day, however often it recovers, and there are few extra messages per hour: the ones
 * that follow are told together when it is over.
 */
export function planAnnouncement(
  missed: MissedRuns,
  /** `announcement` in the context of the rule's last incident for this queue. */
  last: unknown,
  now: number,
  cooldownMs: number
): { isNews: boolean; announcement: Announcement } {
  const parsed = announcementSchema.safeParse(last)
  const previous = parsed.success ? parsed.data : null
  const recent = (previous?.recent ?? []).filter(([at]) => now - at < DAY_MS)
  const known = new Set(recent.flatMap(([, hashes]) => splitHashes(hashes)))
  const later = new Set(
    missed.late
      .filter((item) => !previous || item.lateSince > previous.until)
      .map((item) => hashOf(item.id))
  )
  const extra =
    previous && now - previous.extra.since < Math.max(cooldownMs, MIN_EXTRA_PERIOD_MS)
      ? previous.extra
      : { since: now, count: 0 }
  const isNews =
    previous !== null &&
    now - previous.at >= MIN_EXTRA_GAP_MS &&
    extra.count < MAX_EXTRA_ANNOUNCEMENTS &&
    [...later].some((hash) => !known.has(hash))
  const followed = missed.late.filter((item) => !item.altered).slice(0, MAX_FOLLOWED_SCHEDULES)
  const follow = followed.map((item) => item.id)
  const stopped = followed
    .filter((item) => item.state === 'stopped')
    .map((item) => `${item.dueAt}:${item.id}`)
  return {
    isNews,
    announcement: {
      at: now,
      until: missed.until,
      recent: remember([...later], now, recent),
      follow,
      ...(stopped.length > 0 ? { stopped } : {}),
      ...(follow.length < missed.total ? { followsSome: true } : {}),
      extra: isNews ? { ...extra, count: extra.count + 1 } : extra,
    },
  }
}

const hashOf = (id: string) => createHash('sha256').update(id).digest('hex').slice(0, HASH_LENGTH)
const splitHashes = (hashes: string) => hashes.match(/.{8}/g) ?? []

function remember(
  news: string[],
  now: number,
  recent: Announcement['recent']
): Announcement['recent'] {
  const renewed = new Set(news)
  const groups: Announcement['recent'] = []
  let left = MAX_REMEMBERED_SCHEDULES
  for (const [at, hashes] of [
    [now, news] as const,
    ...recent.map(
      ([at, hashes]) => [at, splitHashes(hashes).filter((hash) => !renewed.has(hash))] as const
    ),
  ]) {
    const kept = hashes.slice(0, left)
    left -= kept.length
    if (kept.length > 0) groups.push([at, kept.join('')])
  }
  return groups
}

/** For a sample that is stored on every poll: a few schedules, and the number of the others. */
export function compactSignals(signals: QueueSignals): QueueSignals {
  const { schedules } = signals
  if (!schedules || schedules.overdue.length <= MAX_STORED_SCHEDULES) return signals
  const newest = [...schedules.overdue].sort((a, b) => b.lateSince - a.lateSince)
  return {
    ...signals,
    schedules: {
      ...schedules,
      overdue: newest.slice(0, MAX_STORED_SCHEDULES),
      omitted: newest.length - MAX_STORED_SCHEDULES,
    },
  }
}

/** Short, because it is stored on every poll; `lastSeen` is left out unless a poll could not tell. */
export function serializeSignals(history: SignalHistory): Record<string, unknown> {
  const { conditions, named, inUse, added, waiting, limitedUntil, hidden, shown, listed } = history
  return {
    n: named,
    u: inUse ? 1 : 0,
    a: added,
    ...(waiting === null ? {} : { w: waiting }),
    ...(limitedUntil === null ? {} : { l: limitedUntil }),
    ...(hidden ? { h: 1 } : {}),
    ...(shown ? { s: 1 } : {}),
    ...(listed ? { t: listed.at } : {}),
    ...(listed?.problem ? { p: listed.problem } : {}),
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
  const { n, u, a, w, l, h, s, p, t, k } = value as Record<string, unknown>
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
  const number = (entry: unknown) => (typeof entry === 'number' ? entry : null)
  return {
    conditions,
    named: n,
    inUse: u === 1,
    added: number(a),
    waiting: number(w),
    limitedUntil: number(l),
    hidden: h === 1,
    shown: s === 1,
    listed: typeof t === 'number' ? { at: t, problem: isWorkerListProblem(p) ? p : null } : null,
  }
}

const signalsSchema: z.ZodType<QueueSignals> = z.object({
  at: z.number(),
  paused: z.boolean(),
  waiting: z.number(),
  working: z.boolean(),
  added: z.number(),
  limitedUntil: z.number(),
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
          altered: z.boolean().optional(),
          dueAt: z.number(),
          state: z.enum(['waiting', 'stopped']),
          lateSince: z.number(),
        })
      ),
      omitted: z.number().optional(),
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
