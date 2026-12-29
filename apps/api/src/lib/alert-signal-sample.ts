/** Reads from Redis what the rules in `alert-signals.ts` need. Only for queues with such a rule. */
import type { Queue } from 'bullmq'
import { describeRedisError, describeRefusal } from './alert-queue-sample'
import type {
  OverdueSchedule,
  QueueSignals,
  SignalPlan,
  SignalsError,
  WorkerListProblem,
} from './alert-signals'
import { databaseOf } from './queue-workers'
import { storableText } from './storable-text'

/**
 * `CLIENT LIST` returns every client of the server, about 460 bytes each, and Redis does nothing else
 * meanwhile. This keeps the reply below 1 MB and the pause to a few milliseconds.
 */
export const MAX_LISTED_CLIENTS = 2_000
/** Schedules that have ended stay in the past for good, so there can be many of them. */
const MAX_SCHEDULES_CHECKED = 500
/** At most 300 bytes. The script cuts later than that, so what it cuts is shortened here as well. */
const MAX_SCHEDULE_ID_LENGTH = 100

/**
 * One call per queue and poll. Everything is O(1) or O(log n), apart from the schedules that are
 * due in the past, of which it looks at the newest 500 at most: none on a healthy queue. The newest
 * come first, so that old ones that never run again cannot hide a run that was missed just now.
 *
 * A schedule's score in the `repeat` set is when it is due next. BullMQ moves it on when a worker
 * starts the run. So a score in the past means that the run still waits, that the schedule has
 * ended (limit, end date), or that BullMQ failed to plan the next run. The last two can only be told
 * apart by the last run. If that is gone, the schedule counts as unclear and raises no alert.
 */
const QUEUE_SIGNALS_SCRIPT = `
local rcall = redis.call
-- Not every Redis user may run TIME. Without it our clock has to do.
local redisNow = tonumber(ARGV[1])
local time = redis.pcall('TIME')
if not time.err then redisNow = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000) end
local at = math.min(tonumber(ARGV[1]), redisNow)
local jobPrefix = ARGV[2]
local paused = rcall('HEXISTS', KEYS[1], 'paused')

-- Counted in one step: a job that is promoted between two reads would be missed or counted twice.
local waiting = 0
if paused == 0 then
  waiting = rcall('LLEN', jobPrefix .. 'wait') + rcall('ZCARD', jobPrefix .. 'prioritized')
    + rcall('ZCOUNT', KEYS[2], '-inf', '(' .. string.format('%.0f', (at + 1) * 4096))
  -- BullMQ 4 keeps a marker in the list.
  local last = rcall('LINDEX', jobPrefix .. 'wait', -1)
  if last and string.sub(last, 1, 2) == '0:' then waiting = waiting - 1 end
end

local working = 0
if ARGV[3] == '1' then
  -- The newest ones: those of a worker that died stay at the other end.
  for _, id in ipairs(rcall('LRANGE', KEYS[3], 0, 4)) do
    if rcall('EXISTS', jobPrefix .. id .. ':lock') == 1 then working = 1 break end
  end
end

-- Set when a worker starts the first job of a period, and gone when the period is over.
local limitedUntil = 0
if ARGV[3] == '1' then
  local left = rcall('PTTL', KEYS[6])
  if left > 0 then
    limitedUntil = redisNow + left
  end
end

local overdue, checked, unclear = {}, 0, 0
if ARGV[4] ~= '' then
  local limit = tonumber(ARGV[5])
  local grace = tonumber(ARGV[4])
  local lastFollowed = 6 + tonumber(ARGV[6])
  -- Found to have stopped while their last run was still there.
  local stopped = {}
  for i = lastFollowed + 1, #ARGV do stopped[ARGV[i]] = true end
  local function isSet(value) return value ~= nil and value ~= cjson.null end
  local function check(id, due)
    local dueText = string.format('%.0f', due)
    local job = rcall('HMGET', KEYS[4] .. ':' .. id .. ':' .. dueText, 'timestamp', 'processedOn',
      'nrjid', 'ats', 'atm')
    local started = tonumber(job[2] or '')
    -- A run that is retried by hand loses its start, but not its attempts.
    local ran = (tonumber(job[4] or '') or 0) > 0 or (tonumber(job[5] or '') or 0) > 0
    local waits = job[1] and not started and not ran
    if not job[1] then
      -- Repeatable jobs of old versions have other ids, but can be told by the time they are due.
      local ids = rcall('ZRANGEBYSCORE', KEYS[2], string.format('%.0f', due * 4096),
        string.format('%.0f', due * 4096 + 4095), 'LIMIT', 0, 10)
      for _, jobId in ipairs(ids) do
        if string.match(jobId, '^repeat:%x+:' .. dueText .. '$') then waits = true end
      end
    end
    if waits then
      overdue[#overdue + 1] = string.sub(id, 1, 400)
      overdue[#overdue + 1] = due
      overdue[#overdue + 1] = 0
      overdue[#overdue + 1] = due
    else
      local s = rcall('HMGET', KEYS[4] .. ':' .. id, 'ic', 'endDate', 'every', 'pattern', 'limit')
      -- BullMQ decides by the last run whether another one follows. What it keeps in the schedule
      -- can lack the limit (older API, older versions) or count wrongly (saved again, 5.44).
      local run = nil
      if job[1] then
        local key = KEYS[4] .. ':' .. id .. ':' .. dueText
        local parsed, opts = pcall(cjson.decode, rcall('HGET', key, 'opts') or '')
        run = parsed and type(opts) == 'table' and type(opts['repeat']) == 'table' and opts['repeat']
      end
      local limit = run and isSet(run['limit']) and (tonumber(run['limit']) or 0)
      local endsAt = tonumber(s[2] or '') or run and tonumber(run['endDate'])
      if limit and (tonumber(run['count']) or 0) >= limit or endsAt and endsAt < at then return end
      local pattern = s[4] or ''
      -- A strategy of the customer's own can end whenever it likes; cron patterns do not.
      local recurs = s[3] or string.sub(pattern, 1, 1) == '@'
        or string.match(pattern, '^%s*%S+%s+%S+%s+%S+%s+%S+%s+%S+%s*%S*%s*$')
          and not string.find(pattern, '[=;]')
      -- The last run by a pattern can be long before the end date, so only intervals are certain.
      -- Close to that date, the clocks may disagree on whether it has passed.
      local goesOn = not s[2] and not (run and isSet(run['endDate']))
        or s[3] and endsAt and endsAt > at + grace
      -- 5.44 can put a schedule that is saved during a run back to a run that has a successor. It
      -- then stops if it has no limit; with one, a later run may have been the last.
      if job[3] and (limit or s[5]) then goesOn = false end
      if s[1] and run and recurs and goesOn or not job[1] and stopped[dueText .. ':' .. id] then
        local lateSince = math.max(due, started or 0)
        if at - lateSince >= grace then
          overdue[#overdue + 1] = string.sub(id, 1, 400)
          overdue[#overdue + 1] = due
          overdue[#overdue + 1] = 1
          overdue[#overdue + 1] = lateSince
        end
      else
        unclear = unclear + 1
      end
    end
  end
  local entries = rcall('ZREVRANGEBYSCORE', KEYS[4], string.format('%.0f', at - grace), '(0',
    'WITHSCORES', 'LIMIT', 0, limit)
  checked = #entries / 2
  local seen = {}
  for i = 1, #entries, 2 do
    seen[entries[i]] = true
    check(entries[i], tonumber(entries[i + 1]))
  end
  -- An open incident can only end if the state of its schedules is known.
  if checked >= limit then
    for i = 7, lastFollowed do
      local due = tonumber(rcall('ZSCORE', KEYS[4], ARGV[i]) or '')
      if due and due > 0 and due <= at - grace and not seen[ARGV[i]] then
        seen[ARGV[i]] = true
        check(ARGV[i], due)
      end
    end
  end
end
return {at, paused, working, tonumber(rcall('GET', KEYS[5]) or '0'), limitedUntil, checked, unclear, overdue, waiting}
`

type SignalsReply = [
  at: number,
  paused: number,
  working: number,
  added: number,
  limitedUntil: number,
  checked: number,
  unclear: number,
  overdue: Array<string | number>,
  waiting: number,
]

interface SignalsClient {
  defineCommand(name: string, definition: { numberOfKeys: number; lua: string }): void
  durabullQueueSignals?: (...args: Array<string | number>) => Promise<SignalsReply>
  info(section: string): Promise<string>
  client(subcommand: 'LIST'): Promise<unknown>
  /** A cluster has no `db`, and only database 0. */
  options?: { db?: number; host?: string }
}

export type SignalQueue = Pick<Queue, 'name' | 'opts' | 'client' | 'keys'>

/** How many clients carry each worker name, or why that cannot be known. */
export type WorkerNames = Map<string, number> | WorkerListProblem

/** One list per connection and poll, shared by all its queues and fetched only if one asks. */
export function createWorkerNames(): (queue: Pick<Queue, 'client'>) => Promise<WorkerNames> {
  let names: Promise<WorkerNames> | undefined
  return (queue) => {
    names ??= readWorkerNames(queue)
    return names
  }
}

async function readWorkerNames(queue: Pick<Queue, 'client'>): Promise<WorkerNames> {
  try {
    const client = (await queue.client) as unknown as SignalsClient
    const clients = /^connected_clients:(\d+)/m.exec(await client.info('clients'))?.[1]
    if (!clients) return 'unsupported'
    if (Number(clients) > MAX_LISTED_CLIENTS) return 'too_many'
    // In a Redis Cluster this lists one node. It is the right one: workers block on a key of
    // their queue, so they are connected to the node that also answers for the queue here.
    const list = await client.client('LIST')
    return typeof list === 'string'
      ? countWorkerNames(list, await databaseOf(client))
      : 'unsupported'
  } catch (error) {
    if (!(error instanceof Error) || error.name !== 'ReplyError') return 'failed'
    return /NOPERM|permission|not allowed/i.test(error.message) ? 'forbidden' : 'unsupported'
  }
}

/**
 * BullMQ names the blocking connection of a worker `<prefix>:<queue in base64>`, followed by
 * `:w:<name>` if the worker has a name. Counts both under the part that stands for the queue. The
 * list covers all databases of the server, and another one can have a queue of the same name. Null
 * counts them all, see `databaseOf`.
 */
export function countWorkerNames(list: string, database: number | null = 0): Map<string, number> {
  const counts = new Map<string, number>()
  const add = (name: string) => counts.set(name, (counts.get(name) ?? 0) + 1)
  for (const line of list.split('\n')) {
    const name = / name=(\S+)/.exec(line)?.[1] ?? ''
    if (!name.includes(':')) continue
    if (database !== null && Number(/ db=(\d+)/.exec(line)?.[1] ?? database) !== database) continue
    add(name)
    for (let at = name.indexOf(':w:'); at !== -1; at = name.indexOf(':w:', at + 1)) {
      add(name.slice(0, at))
    }
  }
  return counts
}

/** Null if Redis did not answer: then these rules stay undecided, and the others go on. */
type SignalsRead = { signals: QueueSignals | null; signalsError?: SignalsError }

export async function readQueueSignals(
  queue: SignalQueue,
  plan: SignalPlan,
  workerNames: (queue: SignalQueue) => Promise<WorkerNames>,
  options: {
    /** Lists the clients even if no rule needs them now, to find out whether that works. */
    alwaysList?: boolean
    /** Schedules to look at even if there are too many others, see `Announcement.follow`. */
    follow?: string[]
    /** Those are all that open incidents know of, so once they recover, all is well. */
    followsAll?: boolean
    /** Schedules known to have stopped, see `Announcement.stopped`. */
    stopped?: string[]
  } = {}
): Promise<SignalsRead> {
  try {
    const client = (await queue.client) as unknown as SignalsClient
    if (!client.durabullQueueSignals) {
      client.defineCommand('durabullQueueSignals', { numberOfKeys: 6, lua: QUEUE_SIGNALS_SCRIPT })
    }
    const follow = options.follow ?? []
    const wantsWorkers = plan.workers.length > 0
    const { meta, delayed, active, repeat, id, limiter } = queue.keys
    const reply = await client.durabullQueueSignals?.(
      meta ?? '',
      delayed ?? '',
      active ?? '',
      repeat ?? '',
      id ?? '',
      limiter ?? '',
      Date.now(),
      queue.keys[''] ?? '',
      wantsWorkers ? '1' : '0',
      plan.graceMinutes === null ? '' : plan.graceMinutes * 60_000,
      MAX_SCHEDULES_CHECKED,
      follow.length,
      ...follow,
      ...(options.stopped ?? [])
    )
    if (!reply) return { signals: null }
    const [
      at,
      paused,
      working,
      added,
      limitedUntil,
      checked,
      unclear,
      flat,
      waiting,
    ]: SignalsReply = reply
    // The list is the largest reply by far, so it is left out while its content does not matter.
    const needsNames =
      wantsWorkers &&
      (options.alwaysList || waiting > 0 || plan.workers.some((config) => !config.onlyWhenWaiting))
    const names = needsNames ? await workerNames(queue) : null
    const name = `${queue.opts.prefix}:${Buffer.from(queue.name).toString('base64')}`
    const signals: QueueSignals = {
      at,
      paused: paused === 1,
      waiting,
      working: working === 1,
      added,
      limitedUntil,
      workers:
        names === null
          ? null
          : typeof names === 'string'
            ? { problem: names }
            : { count: names.get(name) ?? 0 },
      schedules:
        plan.graceMinutes === null
          ? null
          : {
              overdue: readSchedules(flat),
              truncated: checked >= MAX_SCHEDULES_CHECKED && options.followsAll !== true,
              unclear,
            },
    }
    return { signals }
  } catch (error) {
    console.warn(
      `[alert-monitor] Could not read the state of ${queue.name}:`,
      error instanceof Error ? error.message : 'unknown error'
    )
    const isRefused = describeRefusal(error) !== null
    return { signals: null, signalsError: { reason: describeRedisError(error), isRefused } }
  }
}

function readSchedules(flat: Array<string | number>): OverdueSchedule[] {
  const schedules: OverdueSchedule[] = []
  for (let index = 0; index < flat.length; index += 4) {
    const raw = String(flat[index])
    const id = storableText(raw.replace(/\s+/g, ' '), MAX_SCHEDULE_ID_LENGTH)
    schedules.push({
      id,
      // Bytes that are not UTF-8 arrive as U+FFFD.
      ...(id === raw && !raw.includes('\uFFFD') ? {} : { altered: true }),
      dueAt: Number(flat[index + 1]),
      state: flat[index + 2] === 1 ? 'stopped' : 'waiting',
      lateSince: Number(flat[index + 3]),
    })
  }
  return schedules
}
