import type { AlertRule } from '@durabull/dal'
import type { Queue } from 'bullmq'
import { type QueueSnapshot, windowToConfirm } from './alert-evaluator'
import {
  applyEventScan,
  type EventScan,
  type FinishedBucket,
  type HistoryPlan,
  MINUTE_MS,
  minuteOf,
} from './alert-history'

const METRICS_WINDOW_MINUTES = 60
/** Entries one script call may read, so that it never keeps Redis busy for long. */
const SCAN_ENTRIES_PER_CALL = 1_000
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
local time = rcall('TIME')
local skew = tonumber(ARGV[2])
  or tonumber(ARGV[1]) - (tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000))
local startAt = tonumber(ARGV[3])
local cursor = ARGV[4]
local limit = tonumber(ARGV[5])
local countAll = ARGV[6] == '1'

local held = 0
if rcall('HEXISTS', KEYS[2], 'paused') == 1 then
  held = 1
elseif rcall('PTTL', KEYS[3]) > 0 then
  local max = tonumber(rcall('HGET', KEYS[2], 'max') or '')
  if not max or tonumber(rcall('GET', KEYS[3]) or '0') >= max then held = 1 end
end
if held == 1 and not countAll then return {skew, held, 1, '', 0, 0, 0, {}} end

local minutes, failed, completed = {}, {}, {}
local newest, oldest, seen, done = 0, 0, 0, 0
local first = string.format('%.0f', startAt - skew)
while seen < limit and done == 0 do
  local page = rcall('XREVRANGE', KEYS[1], cursor, first, 'COUNT', 50)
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
      if entry[2][i] == 'event' then event = entry[2][i + 1] break end
    end
    if event == 'completed' or event == 'failed' then
      if newest == 0 then newest = ms + skew end
      if not countAll then done = 1 break end
      local minute = math.floor((ms + skew) / 60000)
      if minutes[#minutes] ~= minute then
        minutes[#minutes + 1] = minute
        failed[#minutes] = 0
        completed[#minutes] = 0
      end
      if event == 'failed' then failed[#minutes] = failed[#minutes] + 1
      else completed[#minutes] = completed[#minutes] + 1 end
    end
  end
  if #page < 50 then done = 1 end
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
return {skew, held, done, cursor, reaches, newest, oldest, flat}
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

export async function readQueueSnapshot(
  queue: Pick<Queue, 'getJobCounts' | 'getMetrics'>,
  queueName: string,
  connectionName: string
): Promise<QueueSnapshot> {
  const [jobCounts, failed, completed] = await Promise.all([
    queue.getJobCounts('failed', 'waiting', 'active', 'completed'),
    queue.getMetrics('failed', 0, METRICS_WINDOW_MINUTES),
    queue.getMetrics('completed', 0, METRICS_WINDOW_MINUTES),
  ])
  const series = ({ meta, data }: typeof failed) => ({
    count: meta.count,
    dataPoints: data,
    prevTS: meta.prevTS,
    prevCount: meta.prevCount,
  })
  return {
    queueName,
    connectionName,
    jobCounts: {
      failed: jobCounts.failed ?? 0,
      waiting: jobCounts.waiting ?? 0,
      active: jobCounts.active ?? 0,
      completed: jobCounts.completed ?? 0,
    },
    failedMetrics: series(failed),
    completedMetrics: series(completed),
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
    if (rule.type === 'failure_rate') countAll = true
  }
  if (windowMinutes === 0) return snapshot

  const wanted = minuteOf(now - windowMinutes * MINUTE_MS) * MINUTE_MS
  // An earlier scan that ended before the window would leave a gap that nobody has read.
  if (history.scan && history.scan.to < wanted) history = { ...history, scan: null }
  // Read on from the last scan if it covers the start, or if the stream had nothing older.
  const continues = history.scan && (history.scan.trimmed || history.scan.from <= wanted)
  const from =
    continues && history.scan ? Math.max(wanted, minuteOf(history.scan.to) * MINUTE_MS) : wanted
  try {
    const scan = await scanEvents(queue, from, countAll, budget)
    return scan ? { ...snapshot, history: applyEventScan(history, scan, now, plan) } : snapshot
  } catch (error) {
    // For example a Redis user without access to streams. The other rules must go on.
    console.warn(
      `[alert-monitor] Could not read the events of ${snapshot.queueName}:`,
      error instanceof Error ? error.message : 'unknown error'
    )
    return snapshot
  }
}

async function scanEvents(
  queue: SampledQueue,
  startAt: number,
  countAll: boolean,
  budget: ScanBudget
): Promise<EventScan | null> {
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
  let skew: number | '' = ''
  let cursor = '+'
  for (let call = 0; call < SCAN_CALLS_PER_QUEUE; call += 1) {
    if (budget.calls <= 0) return null
    budget.calls -= 1
    const reply: ScanReply | undefined = await client.durabullScanQueueEvents?.(
      events ?? '',
      meta ?? '',
      limiter ?? '',
      Date.now(),
      skew,
      startAt,
      cursor,
      SCAN_ENTRIES_PER_CALL,
      countAll ? '1' : '0'
    )
    if (!reply) return null
    const [
      replySkew,
      held,
      done,
      nextCursor,
      reaches,
      replyNewest,
      replyOldest,
      counts,
    ]: ScanReply = reply
    skew = replySkew
    cursor = nextCursor
    newest ||= replyNewest
    oldest = replyOldest || oldest
    for (let index = 0; index < counts.length; index += 3) {
      buckets.push({
        minute: counts[index] ?? 0,
        failed: counts[index + 1] ?? 0,
        completed: counts[index + 2] ?? 0,
      })
    }
    const base = { held: held === 1, newestFinishAt: newest || null, buckets }
    if (!countAll && (held === 1 || newest > 0)) {
      return { ...base, from: newest || Date.now(), trimmed: false, counted: false }
    }
    if (done === 1) {
      return reaches === 1
        ? { ...base, from: startAt, trimmed: false, counted: true }
        : { ...base, from: oldest || Date.now(), trimmed: true, counted: true }
    }
  }
  return {
    held: false,
    newestFinishAt: newest || null,
    buckets,
    from: oldest,
    trimmed: true,
    counted: true,
  }
}
