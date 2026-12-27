import type { AlertRule } from '@durabull/dal'
import type { Queue } from 'bullmq'
import { METRICS_READ_MINUTES, type QueueSnapshot, windowToConfirm } from './alert-evaluator'
import {
  applyEventScan,
  type EventScan,
  type FinishedBucket,
  type HistoryPlan,
  longestPoll,
  MAX_WINDOW_MINUTES,
  MINUTE_MS,
  scanBoundaries,
  toSecond,
} from './alert-history'

/**
 * What one script call may read, so that it never keeps Redis busy for long. Entries hold return
 * values, so their size counts as well.
 */
const SCAN_ENTRIES_PER_CALL = 1_000
const SCAN_BYTES_PER_CALL = 2_000_000
/** BullMQ keeps about 10,000 events per queue unless told otherwise. */
const SCAN_CALLS_PER_QUEUE = 10
const SCAN_CALLS_PER_POLL = 200

/**
 * Reads the queue's event stream backwards and returns only counts and times: the entries also
 * hold return values and error texts, which must not leave Redis. Times are translated from the
 * clock of Redis to the caller's.
 */
const SCAN_QUEUE_EVENTS_SCRIPT = `
local rcall = redis.call
local skew = tonumber(ARGV[2])
if not skew then
  -- A Redis user may lack the right to TIME. Then both clocks are taken to agree.
  local time = redis.pcall('TIME')
  skew = time.err and 0
    or tonumber(ARGV[1]) - (tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000))
end
local startAt = tonumber(ARGV[3])
local cursor = ARGV[4]
local limit = tonumber(ARGV[5])
local countAll = ARGV[6] == '1'
local untilAt = tonumber(ARGV[7])
local slotsEnd = tonumber(ARGV[8])
local maxBytes = tonumber(ARGV[9])
local slotMs = tonumber(ARGV[10])
-- Where earlier polls ended, oldest first.
local ends = {}
for i = 11, #ARGV do ends[#ends + 1] = tonumber(ARGV[i]) end

local held = 0
if rcall('HEXISTS', KEYS[2], 'paused') == 1 then
  held = 1
elseif rcall('PTTL', KEYS[3]) > 0 then
  -- Without a limit of the queue itself, the key can be the counter of a worker's own limit, which
  -- only that worker knows. Then only the value that rateLimit() writes is certain.
  local max = tonumber(rcall('HGET', KEYS[2], 'max') or '') or 9007199254740991
  if tonumber(rcall('GET', KEYS[3]) or '0') >= max then held = 1 end
end
if held == 1 and not countAll then return {skew, held, 1, '', 0, 0, 0, {}, 0, 0, 0, 0, 0} end

local minutes, failed, completed = {}, {}, {}
local earlyUntil, earlyFailed, earlyCompleted, lateFailed, lateCompleted = 0, 0, 0, 0, 0
local newest, oldest, seen, done, bytes, size = 0, 0, 0, 0, 0, 10
local first = string.format('%.0f', startAt - skew)
while seen < limit and bytes < maxBytes and done == 0 do
  local page = rcall('XREVRANGE', KEYS[1], cursor, first, 'COUNT', size)
  local before = bytes
  for _, entry in ipairs(page) do
    local dash = string.find(entry[1], '-', 1, true)
    local ms = tonumber(string.sub(entry[1], 1, dash - 1))
    local seq = tonumber(string.sub(entry[1], dash + 1))
    seen = seen + 1
    oldest = ms + skew
    if seq > 0 then
      cursor = string.format('%.0f-%.0f', ms, seq - 1)
    else
      cursor = string.format('%.0f', ms - 1)
    end
    local event
    for i = 1, #entry[2], 2 do
      if entry[2][i] == 'event' then event = entry[2][i + 1] end
      bytes = bytes + #entry[2][i + 1]
    end
    if event == 'completed' or event == 'failed' then
      if newest == 0 then newest = ms + skew end
      if not countAll then done = 1 break end
      if ms + skew < untilAt then
        -- Whole slots of a poll or minute, as the polls count them.
        local minute = math.max(0, math.floor((slotsEnd - ms - skew) / slotMs))
        if minutes[#minutes] ~= minute then
          minutes[#minutes + 1] = minute
          failed[#minutes] = 0
          completed[#minutes] = 0
        end
        -- Only the poll that the scan ends in is of interest, so the count starts again at each.
        while #ends > 0 and ms + skew <= ends[#ends] do
          earlyUntil, earlyFailed, earlyCompleted = table.remove(ends), 0, 0
        end
        local early = earlyUntil > 0 and 1 or 0
        if event == 'failed' then
          failed[#minutes] = failed[#minutes] + 1
          earlyFailed = earlyFailed + early
        else
          completed[#minutes] = completed[#minutes] + 1
          earlyCompleted = earlyCompleted + early
        end
      elseif event == 'failed' then
        lateFailed = lateFailed + 1
      else
        lateCompleted = lateCompleted + 1
      end
    end
  end
  if #page < size then done = 1 end
  -- Large pages save time, but only as long as they are light.
  if bytes - before < 100000 then size = 50 else size = 10 end
end

-- Whether anything older than the start is left tells if the stream still covers all of it.
local reaches = 0
if done == 1 then
  local head = rcall('XRANGE', KEYS[1], '-', '+', 'COUNT', 1)[1]
  if head then
    local headAt = tonumber(string.sub(head[1], 1, string.find(head[1], '-', 1, true) - 1)) + skew
    if headAt <= startAt then reaches = 1 else oldest = headAt end
  end
end
local flat = {}
for i = 1, #minutes do
  flat[#flat + 1] = minutes[i]
  flat[#flat + 1] = failed[i]
  flat[#flat + 1] = completed[i]
end
return {skew, held, done, cursor, reaches, newest, oldest, flat,
  earlyUntil, earlyFailed, earlyCompleted, lateFailed, lateCompleted}
`

type ScanReply = [
  skew: number,
  held: number,
  done: number,
  cursor: string,
  reaches: number,
  newest: number,
  oldest: number,
  counts: number[],
  earlyUntil?: number,
  earlyFailed?: number,
  earlyCompleted?: number,
  lateFailed?: number,
  lateCompleted?: number,
]

interface ScanClient {
  defineCommand(name: string, definition: { numberOfKeys: number; lua: string }): void
  durabullScanQueueEvents?: (...args: Array<string | number>) => Promise<ScanReply>
}

export type SampledQueue = Pick<Queue, 'getJobCounts' | 'getMetrics' | 'client' | 'keys'>

/** Shared by all queues of one poll. */
export interface ScanBudget {
  calls: number
}

export const createScanBudget = (): ScanBudget => ({ calls: SCAN_CALLS_PER_POLL })

type CountClient = {
  time?(): Promise<Array<string | number>>
  zcount(key: string, min: string, max: string): Promise<number>
  zrevrange(key: string, start: number, stop: number, scores: 'WITHSCORES'): Promise<string[]>
}

/**
 * `watch` says what the queue's rules need beyond the totals. That costs a second round trip, but
 * only while the queue has failed jobs, or nothing but delayed ones.
 */
export async function readQueueSnapshot(
  queue: Pick<Queue, 'getJobCounts' | 'getMetrics'> & Partial<Pick<Queue, 'client' | 'keys'>>,
  queueName: string,
  connectionName: string,
  watch?: { plan: HistoryPlan; newestFailure: number | null }
): Promise<QueueSnapshot> {
  // Asked for first, so that it is answered before the totals are read.
  const client = watch && ((await queue.client) as unknown as CountClient | undefined)
  const readAt = Date.now()
  const [redisReadAt, jobCounts, failed, completed] = await Promise.all([
    readRedisTime(client),
    queue.getJobCounts('failed', 'waiting', 'active', 'completed', 'prioritized', 'delayed'),
    queue.getMetrics('failed', 0, METRICS_READ_MINUTES),
    queue.getMetrics('completed', 0, METRICS_READ_MINUTES),
  ])
  const series = ({ meta, data }: typeof failed) => ({
    count: meta.count,
    dataPoints: data,
    prevTS: meta.prevTS,
    prevCount: meta.prevCount,
  })
  const counts = {
    failed: jobCounts.failed ?? 0,
    waiting: (jobCounts.waiting ?? 0) + (jobCounts.prioritized ?? 0),
    active: jobCounts.active ?? 0,
    completed: jobCounts.completed ?? 0,
  }
  const idle = counts.waiting + counts.active === 0
  const [newFailures, overdue] = await Promise.all([
    watch && watch.plan.failureMinutes > 0
      ? readNewFailures(queue, counts.failed, watch.newestFailure)
      : undefined,
    watch?.plan.trackWork && idle && (jobCounts.delayed ?? 0) > 0 ? countOverdue(queue, readAt) : 0,
  ])
  return {
    queueName,
    connectionName,
    jobCounts: { ...counts, waiting: counts.waiting + overdue },
    failedMetrics: series(failed),
    completedMetrics: series(completed),
    readAt,
    ...(redisReadAt === undefined ? {} : { redisReadAt }),
    ...(newFailures ? { newFailures } : {}),
  }
}

/**
 * How far the clock of Redis is from ours is only known up to the time that a call takes. So where
 * the totals were read is remembered in its own clock. Read from an estimate, the events of two
 * polls would overlap, or leave some out.
 */
async function readRedisTime(client: CountClient | undefined): Promise<number | undefined> {
  try {
    const [seconds, micros] = (await client?.time?.()) ?? []
    const time = Number(seconds) * 1_000 + Math.floor(Number(micros) / 1_000)
    return Number.isFinite(time) ? time : undefined
  } catch {
    return undefined
  }
}

type CountedQueue = Parameters<typeof readQueueSnapshot>[0]

/**
 * The total of failed jobs stops growing once `removeOnFail: { count }` is reached, but the newest
 * ones are always there. Comparing them with the newest of the last poll uses only the clock of
 * the workers.
 */
async function readNewFailures(
  queue: CountedQueue,
  total: number,
  newestBefore: number | null
): Promise<QueueSnapshot['newFailures']> {
  if (total === 0) return { count: 0, newest: newestBefore ?? 0 }
  const key = queue.keys?.failed
  if (!key || !queue.client) return undefined
  try {
    const client = (await queue.client) as unknown as CountClient
    const [count, newest] = await Promise.all([
      newestBefore === null ? 0 : client.zcount(key, `(${newestBefore}`, '+inf'),
      client.zrevrange(key, 0, 0, 'WITHSCORES'),
    ])
    const newestNow = Number(newest[1] ?? 0)
    return Number.isFinite(newestNow)
      ? { count, newest: Math.max(newestNow, newestBefore ?? 0) }
      : undefined
  } catch {
    // The totals alone still work, for example for a Redis user with few permissions.
    return undefined
  }
}

/** Workers move delayed jobs on when they are due. If none runs, they stay where they are. */
async function countOverdue(queue: CountedQueue, now: number): Promise<number> {
  const key = queue.keys?.delayed
  if (!key || !queue.client) return 0
  try {
    const client = (await queue.client) as unknown as CountClient
    // BullMQ keeps 12 bits of the score to order jobs of the same millisecond.
    return await client.zcount(key, '-inf', `(${(now + 1) * 0x1000}`)
  } catch {
    return 0
  }
}

/**
 * Totals cannot tell a queue without progress from one that removes its finished jobs. So before
 * a rule acts on missing completions, the queue's event stream has to agree. Queues without such
 * a rule at its limit cost nothing here. If the stream cannot tell, the rule stays undecided.
 */
export async function confirmWithEvents(
  queue: SampledQueue,
  snapshot: QueueSnapshot,
  rules: AlertRule[],
  capturedAt: Date,
  plan: HistoryPlan,
  budget: ScanBudget
): Promise<QueueSnapshot> {
  if (!snapshot.history) return snapshot
  let history = snapshot.history
  const now = capturedAt.getTime()
  let windowMinutes = 0
  let countAll = false
  for (const rule of rules) {
    const minutes = windowToConfirm(rule, snapshot, now)
    if (minutes === null) continue
    windowMinutes = Math.max(windowMinutes, minutes)
    if (rule.type !== 'queue_stalled') countAll = true
  }
  if (windowMinutes === 0) return snapshot
  if (plan.failureMinutes > 0 && history.scan?.open) {
    // Only a scan that counts from there settles what the last one left open.
    windowMinutes = Math.max(windowMinutes, (now - history.scan.until) / MINUTE_MS)
    countAll = true
  }

  // At least all of the last poll, or nobody could tell which of its jobs are in a shorter window.
  const wanted = now - Math.max(windowMinutes * MINUTE_MS, longestPoll(history.pollIntervalMs))
  // An earlier scan that ended before the window would leave a gap that nobody has read.
  if (history.scan && history.scan.until < wanted) history = { ...history, scan: null }
  // Read on from the last scan if it covers the start, or if the stream had nothing older.
  const continues = history.scan && (history.scan.trimmed || history.scan.from <= wanted)
  const from = continues && history.scan ? history.scan.until : wanted
  try {
    // As fine as the polls, but not in more slots than the longest window has minutes.
    const slotMs = Math.min(
      MINUTE_MS,
      Math.max(history.pollIntervalMs ?? MINUTE_MS, (now - from) / MAX_WINDOW_MINUTES)
    )
    const until = snapshot.readAt ?? now
    // Slots end where a gap did, so that each one is either in it or not.
    const gapEnd = history.gap?.to ?? now
    const slotsEnd = gapEnd + Math.ceil((now - gapEnd) / slotMs) * slotMs
    const continued = Boolean(continues)
    const { redisReadAt } = snapshot
    const skew = redisReadAt === undefined ? '' : until - redisReadAt
    // What the last scan knew in the clock of Redis, as this poll translates it.
    const lastReadTo = continues ? history.scan?.readTo : undefined
    const shift = skew === '' || lastReadTo === undefined ? 0 : lastReadTo + skew - from
    const [first, ...others] = scanBoundaries(history, from, continued)
    const boundaries = first === undefined ? [] : [first + (continued ? shift : 0), ...others]
    const read = await scanEvents(
      queue,
      from + shift,
      until,
      slotsEnd,
      countAll,
      budget,
      slotMs,
      boundaries,
      skew
    )
    if (read && first !== undefined && read.early.until === boundaries[0]) read.early.until = first
    const scan = read && {
      ...read,
      continued,
      ...(redisReadAt === undefined ? {} : { readTo: redisReadAt }),
    }
    return scan ? { ...snapshot, history: applyEventScan(history, scan, now, plan) } : snapshot
  } catch (error) {
    // For example a Redis user without access to streams. The other rules must go on.
    console.warn(
      `[alert-monitor] Could not read the events of ${snapshot.queueName}:`,
      error instanceof Error ? error.message : 'unknown error'
    )
    return { ...snapshot, eventsError: describeRedisError(error) }
  }
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : '')

/** For users to read, or null. The message of Redis itself can hold the name of its user. */
export function describeRefusal(error: unknown): string | null {
  const message = messageOf(error)
  const command = /run the '([\w|]+)' command/.exec(message)?.[1]
  if (command) return `The Redis user is not allowed to run ${command.toUpperCase()}.`
  if (/NOPERM|ACL failure|can't run this command/.test(message)) {
    return 'The Redis user lacks a permission.'
  }
  return null
}

export function describeRedisError(error: unknown): string {
  const code = /^[A-Z]{3,}\b/.exec(messageOf(error))?.[0]
  return (
    describeRefusal(error) ??
    (code ? `Redis answered with the error ${code}.` : 'The request to Redis failed.')
  )
}

async function scanEvents(
  queue: SampledQueue,
  startAt: number,
  /** When the totals were read. Later events belong to the next poll, or they count twice. */
  until: number,
  slotsEnd: number,
  countAll: boolean,
  budget: ScanBudget,
  slotMs: number,
  boundaries: number[],
  /** How far our clock is ahead of the one of Redis. The first call has to estimate it if empty. */
  skew: number | ''
): Promise<Omit<EventScan, 'continued'> | null> {
  const client = (await queue.client) as unknown as ScanClient
  if (!client.durabullScanQueueEvents) {
    client.defineCommand('durabullScanQueueEvents', {
      numberOfKeys: 3,
      lua: SCAN_QUEUE_EVENTS_SCRIPT,
    })
  }
  const { events, meta, limiter } = queue.keys
  const buckets: FinishedBucket[] = []
  let newest = 0
  let oldest = 0
  let knownSkew = skew
  let cursor = '+'
  let held = false
  let early = { until: 0, failed: 0, completed: 0 }
  const late = { failed: 0, completed: 0 }
  for (let call = 0; call < SCAN_CALLS_PER_QUEUE && budget.calls > 0; call += 1) {
    budget.calls -= 1
    const reply: ScanReply | undefined = await client.durabullScanQueueEvents?.(
      events ?? '',
      meta ?? '',
      limiter ?? '',
      Date.now(),
      knownSkew,
      startAt,
      cursor,
      SCAN_ENTRIES_PER_CALL,
      countAll ? '1' : '0',
      until,
      slotsEnd,
      SCAN_BYTES_PER_CALL,
      slotMs,
      ...boundaries.filter((end) => early.until === 0 || end <= early.until)
    )
    if (!reply) return null
    const [
      replySkew,
      replyHeld,
      done,
      nextCursor,
      reaches,
      replyNewest,
      replyOldest,
      counts,
      earlyUntil = 0,
      earlyFailed = 0,
      earlyCompleted = 0,
      lateFailed = 0,
      lateCompleted = 0,
    ]: ScanReply = reply
    if (earlyUntil > 0) {
      const same = earlyUntil === early.until ? early : { failed: 0, completed: 0 }
      early = {
        until: earlyUntil,
        failed: same.failed + earlyFailed,
        completed: same.completed + earlyCompleted,
      }
    }
    late.failed += lateFailed
    late.completed += lateCompleted
    knownSkew = replySkew
    cursor = nextCursor
    held = replyHeld === 1
    newest ||= replyNewest
    oldest = replyOldest || oldest
    for (let index = 0; index < counts.length; index += 3) {
      buckets.push({
        at: toSecond(Math.min(until, slotsEnd - (counts[index] ?? 0) * slotMs)),
        failed: counts[index + 1] ?? 0,
        completed: counts[index + 2] ?? 0,
      })
    }
    const base = { held, until, newestFinishAt: newest || null, buckets, early, late, empty: false }
    if (!countAll && (held || newest > 0)) {
      return { ...base, from: newest || until, trimmed: false, counted: false }
    }
    if (done === 1) {
      return reaches === 1
        ? { ...base, from: startAt, trimmed: false, counted: true }
        : { ...base, from: oldest || until, trimmed: true, empty: oldest === 0, counted: true }
    }
  }
  // Not finished, so it is known only back to the oldest event read.
  if (oldest === 0) return null
  return {
    held,
    until,
    newestFinishAt: newest || null,
    buckets,
    early,
    late,
    from: oldest,
    trimmed: true,
    empty: false,
    counted: true,
  }
}
