import type { QueueHistoryEntry, QueueHistoryGap } from '@durabull/dal'

/**
 * Reads the counters of several queues, KEYS being their prefixes ("bull:orders:"), ARGV[1] the
 * time from which finished jobs are counted. It only reads, with commands whose cost does not
 * depend on the number of jobs (ZCOUNT is logarithmic), and only touches one job hash per queue.
 *
 * A script instead of single commands because each queue's numbers must belong to the same moment
 * (jobs in = jobs still there + jobs out), and because single commands would send over twenty
 * times as many bytes (1.1 KB per queue instead of 50 bytes). BullMQ itself builds its keys the
 * same way, so ACLs and proxies that let BullMQ work let this work. `pcall` keeps one broken key
 * from failing the others.
 *
 * `opts` is decoded inside Redis for the delay alone: BullMQ sets the hash field "delay" to 0 once
 * a delayed job becomes ready, and without it such a job would seem to wait since it was added.
 */
export const QUEUE_READING_SCRIPT = `local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
local since = '(' .. ARGV[1]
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
    local ok, opts = pcall(cjson.decode, redis.pcall('HGET', base .. id, 'opts'))
    if ok and type(opts) == 'table' and type(opts.delay) == 'number' then from = from + opts.delay end
  end
  return math.floor(math.max(0, now - math.max(from, tonumber(job[2] or 0) or 0)) / 1000)
end
local out = {now}
for index, base in ipairs(KEYS) do
  local values = {
    int('LLEN', base .. 'wait'), int('LLEN', base .. 'paused'), int('ZCARD', base .. 'prioritized'),
    int('ZCARD', base .. 'delayed'), int('LLEN', base .. 'active'),
    int('ZCARD', base .. 'waiting-children'), int('ZCARD', base .. 'failed'),
    int('GET', base .. 'id'), int('HGET', base .. 'metrics:completed', 'count'),
    int('HGET', base .. 'metrics:failed', 'count'), int('ZCOUNT', base .. 'completed', since, '+inf'),
    int('ZCOUNT', base .. 'failed', since, '+inf'), int('EXISTS', base .. 'meta')
  }
  local complete = true
  for position = 1, 13 do if values[position] == nil then complete = false end end
  if complete then
    values[14] = age(base)
    for position = 1, 14 do values[position] = string.format('%.0f', values[position]) end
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
  /** Jobs finished since the previous reading that Redis still has. */
  keptCompleted: number
  keptFailed: number
  oldestWaitingSeconds: number | null
}

/** Null when the queue does not exist (any more) or one of its keys could not be read. */
export function parseQueueReading(line: unknown): QueueReading | null {
  if (typeof line !== 'string' || line === '') return null
  const values = line.split(' ').map(Number)
  if (values.length !== 14 || !values.every(Number.isFinite)) return null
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
    keptCompleted: values[10],
    keptFailed: values[11],
    oldestWaitingSeconds: optional(values[13]),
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
 * What happened between two readings, or null where that cannot be known.
 *
 * Jobs added come from BullMQ's job counter. Finished jobs come from the workers' own counters when
 * they keep them. Otherwise the finished jobs Redis still has are counted, but only if they account
 * for every job that left the queue: with `removeOnComplete` they do not, and a zero would be wrong.
 */
export function measureThroughput(previous: QueueReading, current: QueueReading): Throughput {
  const added = (current.jobCounter ?? 0) - (previous.jobCounter ?? 0)
  const countedCompleted = (current.metricsCompleted ?? 0) - (previous.metricsCompleted ?? 0)
  const countedFailed = (current.metricsFailed ?? 0) - (previous.metricsFailed ?? 0)
  if (added < 0 || countedCompleted < 0 || countedFailed < 0) {
    // The queue was obliterated, or Redis was flushed or restored: the difference means nothing.
    return { added: null, completed: null, failures: null, gap: 'reset' }
  }

  const { keptCompleted, keptFailed } = current
  const left = added - (unfinished(current) - unfinished(previous))
  const hasMetrics = current.metricsCompleted !== null || current.metricsFailed !== null
  const counted = countedCompleted + countedFailed
  // Counters that stand still although jobs finish belong to workers that no longer keep them.
  if (hasMetrics && (counted > 0 || (left <= 0 && keptCompleted + keptFailed === 0))) {
    return { added, completed: countedCompleted, failures: countedFailed, gap: null }
  }

  const missing = left - keptCompleted - keptFailed
  // Failed jobs that were retried leave the failed set without being added again.
  const retried = previous.failed + keptFailed > current.failed
  // Workers' clocks can put a few jobs on the other side of the interval.
  const allKept = keptCompleted > 0 ? missing <= Math.max(1, left * 0.02) : missing <= 0 && !retried
  // An older failed job that is still there proves that no newer one was dropped. Without one,
  // `removeOnFail` may have capped the set.
  const failedKept = allKept || keptFailed < current.failed
  return {
    added,
    completed: allKept ? keptCompleted : null,
    failures: failedKept ? keptFailed : null,
    gap: allKept && failedKept ? null : 'untraceable',
  }
}

/**
 * `previous` is the reading before, undefined when the queue had none, or null when the whole
 * sample has none; the row says that once for all of its queues.
 */
export function toHistoryEntry(
  current: QueueReading,
  previous: QueueReading | null | undefined
): QueueHistoryEntry {
  const throughput: Throughput = previous
    ? measureThroughput(previous, current)
    : {
        added: null,
        completed: null,
        failures: null,
        gap: previous === undefined ? 'baseline' : null,
      }
  const unknown = (count: number | null) => (count === null && previous !== null ? 1 : 0)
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
