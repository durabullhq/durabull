import type { QueueHistoryEntry, QueueHistoryGap } from '@durabull/dal'

/**
 * Reads the counters of several queues, KEYS being their prefixes ("bull:orders:"), ARGV our own
 * time and then the time from which each one's finished jobs are counted, or one time for all. Our
 * own is for Redis users who may not run TIME, which BullMQ does not need. It only reads, with
 * commands whose cost does not depend on the number of jobs (ZCOUNT is logarithmic), and only
 * touches one job hash per queue.
 *
 * A script instead of single commands because each queue's numbers must belong to the same moment
 * (jobs in = jobs still there + jobs out), and because single commands would send over twenty
 * times as many bytes (1.1 KB per queue instead of 50 bytes). BullMQ itself builds its keys the
 * same way, so ACLs and proxies that let BullMQ work let this work. `pcall` keeps one broken key
 * from failing the others.
 *
 * `opts` is decoded inside Redis for the delay alone: BullMQ sets the hash field "delay" to 0 once
 * a delayed job becomes ready, and without it such a job would seem to wait since it was added.
 * Most options have no delay, and searching them is far cheaper than decoding them.
 */
export const QUEUE_READING_SCRIPT = `local time = redis.pcall('TIME')
local now = time.err and tonumber(ARGV[1])
  or tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
local ahead = '(' .. string.format('%.0f', now)
local function int(...)
  local value = redis.pcall(...)
  if type(value) == 'table' then return nil end
  return tonumber(value or -1)
end
local function age(base)
  local id = redis.pcall('LINDEX', base .. 'wait', -1) or redis.pcall('LINDEX', base .. 'paused', -1)
  if type(id) ~= 'string' then return -1 end
  local job = redis.pcall('HMGET', base .. id, 'timestamp', 'processedOn')
  local from = tonumber(job[1] or nil)
  if not from then return -1 end
  local size = int('HSTRLEN', base .. id, 'opts')
  if size and size > 2 and size < 8192 then
    local text = redis.pcall('HGET', base .. id, 'opts')
    local ok, opts = false, nil
    if type(text) == 'string' and string.find(text, '"delay"', 1, true) then
      ok, opts = pcall(cjson.decode, text)
    end
    if ok and type(opts) == 'table' and type(opts.delay) == 'number' then from = from + opts.delay end
  end
  return math.floor(math.max(0, now - math.max(from, tonumber(job[2] or 0) or 0)) / 1000)
end
local out = {now}
for index, base in ipairs(KEYS) do
  local since = '(' .. (ARGV[index + 1] or ARGV[2])
  local values = {
    int('LLEN', base .. 'wait'), int('LLEN', base .. 'paused'), int('ZCARD', base .. 'prioritized'),
    int('ZCARD', base .. 'delayed'), int('LLEN', base .. 'active'),
    int('ZCARD', base .. 'waiting-children'), int('ZCARD', base .. 'failed'),
    int('GET', base .. 'id'), int('HGET', base .. 'metrics:completed', 'count'),
    int('HGET', base .. 'metrics:failed', 'count'), int('ZCOUNT', base .. 'completed', since, '+inf'),
    int('ZCOUNT', base .. 'failed', since, '+inf'), int('EXISTS', base .. 'meta'),
    int('ZCARD', base .. 'completed'), int('ZCOUNT', base .. 'completed', ahead, '+inf'),
    int('ZCOUNT', base .. 'failed', ahead, '+inf')
  }
  local complete = true
  for position = 1, 16 do if values[position] == nil then complete = false end end
  if complete then
    values[17] = age(base)
    for position = 1, 17 do values[position] = string.format('%.0f', values[position]) end
    out[index + 1] = table.concat(values, ' ')
  else
    out[index + 1] = ''
  end
end
return out`

/** Numbers of one queue at one moment. Null stands for a key that does not exist. */
export interface QueueReading {
  /** Waiting to be picked up: the wait, paused and prioritized lists. */
  waiting: number
  delayed: number
  active: number
  waitingChildren: number
  failed: number
  /** BullMQ raises this for every job that is added, so its growth is the number of jobs added. */
  jobCounter: number | null
  /** Lifetime counts, which workers only keep with their `metrics` option. */
  metricsCompleted: number | null
  metricsFailed: number | null
  /** Completed jobs that Redis still has. */
  completed: number
  /** Those stamped after the previous reading. The time is the worker's, not that of Redis. */
  recentCompleted: number
  recentFailed: number
  /** Those stamped later than this reading, by workers whose clocks run ahead. */
  aheadCompleted: number
  aheadFailed: number
  oldestWaitingSeconds: number | null
}

/** False when Redis refused one of the queue's keys, which says nothing about the queue. */
export function isReadable(line: unknown): boolean {
  return typeof line === 'string' && line !== ''
}

/** Null when the queue does not exist (any more) or one of its keys could not be read. */
export function parseQueueReading(line: unknown): QueueReading | null {
  if (typeof line !== 'string' || line === '') return null
  const values = line.split(' ').map(Number)
  if (values.length !== 17 || !values.every(Number.isFinite)) return null
  const optional = (value: number) => (value < 0 ? null : value)
  const [wait, paused, prioritized, delayed, active, waitingChildren, failed] = values
  const reading: QueueReading = {
    waiting: wait + paused + prioritized,
    delayed,
    active,
    waitingChildren,
    failed,
    jobCounter: optional(values[7]),
    metricsCompleted: optional(values[8]),
    metricsFailed: optional(values[9]),
    recentCompleted: values[10],
    recentFailed: values[11],
    completed: values[13],
    aheadCompleted: values[14],
    aheadFailed: values[15],
    oldestWaitingSeconds: optional(values[16]),
  }
  const exists =
    values[12] > 0 || reading.jobCounter !== null || unfinished(reading) > 0 || failed > 0
  return exists ? reading : null
}

function unfinished(reading: QueueReading): number {
  return reading.waiting + reading.delayed + reading.active + reading.waitingChildren
}

interface Throughput {
  added: number | null
  completed: number | null
  failures: number | null
  gap: QueueHistoryGap | null
}

/**
 * Finished jobs that Redis kept since the previous reading. Jobs that were already there with a
 * stamp from the future are not counted again. A stamp from the past, by a worker whose clock is
 * behind, escapes the time range, but then the set has grown by more than the range shows.
 */
function keptSince(recent: number, aheadBefore: number, before: number, now: number): number {
  return Math.max(0, recent - aheadBefore, now - before)
}

/** How much of a count may be missing before it is not shown. Never applied to zero. */
const TOLERATED_LOSS = 0.02

/**
 * What happened between two readings, or null where that cannot be known.
 *
 * Jobs added come from BullMQ's job counter. For finished jobs there are two sources, the workers'
 * own counters and the finished jobs Redis still has. Both can miss jobs but never invent them, so
 * the larger one is used, and it is compared with the number of jobs that left the queue. If that
 * is larger, jobs finished unseen (`removeOnComplete`, `removeOnFail`), or were removed or ignored
 * as duplicates, which looks the same. Then a zero would be a guess and is not reported.
 */
export function measureThroughput(previous: QueueReading, current: QueueReading): Throughput {
  const added = (current.jobCounter ?? 0) - (previous.jobCounter ?? 0)
  const countedCompleted = (current.metricsCompleted ?? 0) - (previous.metricsCompleted ?? 0)
  const countedFailed = (current.metricsFailed ?? 0) - (previous.metricsFailed ?? 0)
  if (added < 0 || countedCompleted < 0 || countedFailed < 0) {
    // The queue was obliterated, or Redis was flushed or restored: the difference means nothing.
    return { added: null, completed: null, failures: null, gap: 'reset' }
  }

  const keptFailed = keptSince(
    current.recentFailed,
    previous.aheadFailed,
    previous.failed,
    current.failed
  )
  const completed = Math.max(
    countedCompleted,
    keptSince(
      current.recentCompleted,
      previous.aheadCompleted,
      previous.completed,
      current.completed
    )
  )
  const failures = Math.max(countedFailed, keptFailed)
  const left = added - (unfinished(current) - unfinished(previous))
  // Older failed jobs that are gone were either retried, and then finished without being added
  // again, or removed. A set that did not shrink was most likely trimmed to its usual size.
  const goneFailed = previous.failed + keptFailed - current.failed
  const likelyLost =
    left + (current.failed >= previous.failed ? 0 : goneFailed) - completed - failures
  const possiblyLost = left + goneFailed - completed - failures

  const hasMetrics = countedCompleted + countedFailed > 0
  const isKnown = (count: number) =>
    count === 0
      ? possiblyLost <= 0 || (hasMetrics && likelyLost <= 0)
      : hasMetrics || likelyLost <= TOLERATED_LOSS * (count + likelyLost)
  const completedKnown = isKnown(completed)
  const failuresKnown = isKnown(failures)
  const allKnown = completedKnown && failuresKnown
  const complete = allKnown && likelyLost <= TOLERATED_LOSS * (completed + failures + likelyLost)
  return {
    added,
    completed: completedKnown ? completed : null,
    failures: failuresKnown ? failures : null,
    gap: complete ? null : hasMetrics ? 'incomplete' : 'untraceable',
  }
}

/**
 * `previous` is the reading before, undefined when the queue had none, or null when the whole
 * sample has none; the row says that once for all of its queues. `seconds` is the time between.
 */
export function toHistoryEntry(
  current: QueueReading,
  previous: QueueReading | null | undefined,
  seconds: number
): QueueHistoryEntry {
  const throughput: Throughput = previous
    ? measureThroughput(previous, current)
    : {
        added: null,
        completed: null,
        failures: null,
        gap: previous === undefined ? 'baseline' : null,
      }
  const unknown = (count: number | null) => (count === null && previous !== null ? seconds : 0)
  return {
    waiting: current.waiting,
    delayed: current.delayed,
    active: current.active,
    failed: current.failed,
    added: throughput.added ?? 0,
    completed: throughput.completed ?? 0,
    failures: throughput.failures ?? 0,
    oldestWaitingSeconds: current.oldestWaitingSeconds,
    addedUnknown: unknown(throughput.added),
    completedUnknown: unknown(throughput.completed),
    failuresUnknown: unknown(throughput.failures),
    gap: throughput.gap,
  }
}
