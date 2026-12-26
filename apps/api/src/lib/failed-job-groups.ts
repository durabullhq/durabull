import { createHash } from 'node:crypto'
import { Job, type JobJsonRaw, type Queue } from 'bullmq'
import { toFailurePattern } from './failure-pattern'

/**
 * Newest failed jobs one request looks at. A thousand show what is wrong right now, and cost
 * about 100 small scripts and at most 3 MB: up to 2 KB of reason and 1 KB of name for each job.
 */
export const MAX_EXAMINED_JOBS = 1_000
export const MAX_GROUPS = 50
/** Longer reasons are compared by their first and last bytes, so the rest is never sent. */
const REASON_HEAD_BYTES = 1_536
const REASON_TAIL_BYTES = 512
const MAX_NAME_BYTES = 1_024
/** Less than what is read, because ids shrink to placeholders and the cut must not show. */
const PATTERN_HEAD_LENGTH = 900
const PATTERN_TAIL_LENGTH = 300
const MAX_SHOWN_REASON_LENGTH = 450
const MAX_SHOWN_NAME_LENGTH = 200
/** Grouping is work on the event loop, so other requests get a turn after each batch. */
const READ_BATCH_SIZE = 100
/** Redis does nothing else while a script runs, so each one reads only a few jobs. */
const JOBS_PER_SCRIPT = 10
const RETRY_BATCH_SIZE = 25
/** The browser gives up after 30 s, and would not learn what was retried. */
const RETRY_TIME_LIMIT_MS = 20_000
const MAX_REPORTED_ERRORS = 20

/**
 * Returns name, reason and, when the reason was too long, its end. Measuring and cutting happen in
 * one step, so a reason that changes meanwhile cannot slip past the limit.
 */
const READ_CAPPED = `local out = {}
for i, key in ipairs(KEYS) do
  local job = redis.call('HMGET', key, 'name', 'failedReason')
  local name, reason, tail = job[1], job[2], false
  if name and #name > ${MAX_NAME_BYTES} then
    name = string.sub(name, 1, ${MAX_NAME_BYTES}) .. redis.sha1hex(name)
  end
  if reason and #reason > ${REASON_HEAD_BYTES + REASON_TAIL_BYTES} then
    tail = string.sub(reason, -${REASON_TAIL_BYTES})
    reason = string.sub(reason, 1, ${REASON_HEAD_BYTES})
  end
  out[i] = { name, reason, tail }
end
return out`

export interface FailedJobGroup {
  id: string
  jobName: string
  /** What the reasons have in common. Null when the jobs failed without one. */
  pattern: string | null
  count: number
  firstSeen: number
  lastSeen: number
  /** The newest job of the group. */
  example: { jobId: string; reason: string | null }
  /** One short fingerprint for each counted failure. A retry touches these and no others. */
  failures: string[]
}

export interface FailedJobGroupsResult {
  groups: FailedJobGroup[]
  /** Groups beyond the ones listed. */
  rest: { groups: number; jobs: number }
  examined: number
  /** All failed jobs of the queue. */
  total: number
  /** Older failed jobs exist that were not examined. */
  limited: boolean
}

/** What somebody agreed to retry: failures of a listing, and when the first and last happened. */
export interface RetryRequest {
  failures: string[]
  oldest: number
  newest: number
}

/** The counts after `requested` add up to it. */
export interface GroupRetryResult {
  requested: number
  retried: number
  /** Removed, retried or failed again by somebody else in the meantime. */
  skipped: number
  /** Refused by Redis or BullMQ. */
  failed: number
  /** Sent, but the connection or the time ended before an answer: retried or not. */
  unconfirmed: number
  /** Not attempted. */
  remaining: number
  errors: Array<{ jobId: string; error: string }>
}

interface FailedEntry {
  jobId: string
  failedAt: number
}

interface FailedJobReason extends FailedEntry {
  name: string
  /** Start and end of a long reason */
  reason: string | null
  pattern: string | null
  groupId: string
}

type RedisClient = Awaited<Queue['client']>
type Pipeline = ReturnType<RedisClient['pipeline']>

/** Runs a pipeline and throws if Redis refused any of it, so a refusal is never taken for "no value". */
async function run(pipeline: Pipeline): Promise<unknown[]> {
  const replies = (await pipeline.exec()) ?? []
  return replies.map(([error, value]) => {
    if (error) throw error
    return value
  })
}

function parseEntries(reply: string[]): FailedEntry[] {
  const entries: FailedEntry[] = []
  for (let i = 0; i + 1 < reply.length; i += 2) {
    entries.push({ jobId: reply[i], failedAt: Number(reply[i + 1]) })
  }
  return entries
}

/** Names one failure of one job: when the job fails again, that is another failure. */
export function getFailureFingerprint({ jobId, failedAt }: FailedEntry): string {
  return createHash('sha256').update(`${failedAt}:${jobId}`).digest('base64url').slice(0, 10)
}

function getGroupId(name: string, pattern: string | null): string {
  return createHash('sha256')
    .update(JSON.stringify([name, pattern]))
    .digest('hex')
    .slice(0, 32)
}

function truncate(text: string, maxLength: number): string {
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text
}

/** Libraries put the cause first or last, after a code frame, so both ends stay. */
function truncateMiddle(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text
  const tailLength = Math.floor(maxLength / 3)
  return `${text.slice(0, maxLength - tailLength)} … ${text.slice(-tailLength)}`
}

/** A cut can go through an id or a character, and half of one would look like another cause. */
function dropPartialEnd(head: string): string {
  const end = head.lastIndexOf(' ')
  return end > 0 ? head.slice(0, end) : head.replace(/\uFFFD/g, '')
}

function dropPartialStart(tail: string): string {
  return tail.slice(tail.indexOf(' ') + 1).replace(/^\uFFFD+/, '')
}

function readReason(head: string | null, tail: string | null) {
  if (head === null || tail === null) return { reason: head, pattern: toFailurePattern(head) }
  const start = dropPartialEnd(head)
  const end = dropPartialStart(tail)
  // Where the reading stopped depends on the length of the ids, so the edges are left out.
  const patternStart = (toFailurePattern(start) ?? '').slice(0, PATTERN_HEAD_LENGTH)
  const patternEnd = (toFailurePattern(end) ?? '').slice(-PATTERN_TAIL_LENGTH)
  return { reason: `${start} … ${end}`, pattern: `${patternStart} … ${patternEnd}` }
}

async function readReasons(
  queue: Queue,
  client: RedisClient,
  entries: FailedEntry[]
): Promise<FailedJobReason[]> {
  const pipeline = client.pipeline()
  for (let start = 0; start < entries.length; start += JOBS_PER_SCRIPT) {
    const keys = entries
      .slice(start, start + JOBS_PER_SCRIPT)
      .map(({ jobId }) => queue.toKey(jobId))
    pipeline.eval(READ_CAPPED, keys.length, ...keys)
  }
  const replies = (await run(pipeline)).flat() as Array<Array<string | null>>

  const jobs: FailedJobReason[] = []
  entries.forEach((entry, index) => {
    const [name, head, tail] = replies[index]
    // Removed since the list was read: BullMQ stores a name for every job.
    if (name === null) return
    const { reason, pattern } = readReason(head, tail)
    jobs.push({ ...entry, name, reason, pattern, groupId: getGroupId(name, pattern) })
  })
  return jobs
}

/** Loads that are running, so that people who open the view at the same moment share one. */
const loads = new WeakMap<Queue, Promise<FailedJobGroupsResult>>()

export function getFailedJobGroups(queue: Queue): Promise<FailedJobGroupsResult> {
  const running = loads.get(queue)
  if (running) return running
  const load = loadFailedJobGroups(queue).finally(() => {
    if (loads.get(queue) === load) loads.delete(queue)
  })
  loads.set(queue, load)
  return load
}

async function loadFailedJobGroups(queue: Queue): Promise<FailedJobGroupsResult> {
  const client = await queue.client
  const failedKey = queue.toKey('failed')
  const [total, reply] = (await run(
    client
      .pipeline()
      .zcard(failedKey)
      .zrevrange(failedKey, 0, MAX_EXAMINED_JOBS - 1, 'WITHSCORES')
  )) as [number, string[]]
  // Newest first
  const entries = parseEntries(reply)

  const byId = new Map<string, FailedJobGroup>()
  let examined = 0
  // Only one batch of reasons is ever held in memory.
  for (let start = 0; start < entries.length; start += READ_BATCH_SIZE) {
    const batch = entries.slice(start, start + READ_BATCH_SIZE)
    for (const job of await readReasons(queue, client, batch)) {
      examined++
      const group = byId.get(job.groupId)
      if (group) {
        group.count++
        group.firstSeen = job.failedAt
        group.failures.push(getFailureFingerprint(job))
        continue
      }
      byId.set(job.groupId, {
        id: job.groupId,
        jobName: truncate(job.name, MAX_SHOWN_NAME_LENGTH),
        pattern: job.pattern,
        count: 1,
        firstSeen: job.failedAt,
        lastSeen: job.failedAt,
        example: {
          jobId: job.jobId,
          reason: job.pattern && truncateMiddle(job.reason ?? '', MAX_SHOWN_REASON_LENGTH),
        },
        failures: [getFailureFingerprint(job)],
      })
    }
  }

  const sorted = [...byId.values()].sort((a, b) => b.count - a.count || b.lastSeen - a.lastSeen)
  const rest = sorted.slice(MAX_GROUPS)
  return {
    groups: sorted.slice(0, MAX_GROUPS),
    rest: { groups: rest.length, jobs: rest.reduce((sum, group) => sum + group.count, 0) },
    examined,
    total,
    limited: total > entries.length,
  }
}

/** Finds the requested failures that are still there, oldest first. */
async function findFailures(queue: Queue, client: RedisClient, request: RetryRequest) {
  const wanted = new Set(request.failures)
  // Other causes failed in between, and more jobs than were examined can share the oldest time.
  const limit = 2 * MAX_EXAMINED_JOBS
  const reply = await client.zrevrangebyscore(
    queue.toKey('failed'),
    request.newest,
    request.oldest,
    'WITHSCORES',
    'LIMIT',
    0,
    limit
  )
  const entries = parseEntries(reply)
  return {
    found: entries.filter((entry) => wanted.has(getFailureFingerprint(entry))).reverse(),
    sawAll: entries.length < limit,
  }
}

/** BullMQ's codes for "job does not exist" and "job is not in the failed state". */
function isNoLongerFailed(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code
  return code === -1 || code === -3
}

/** After one of these Redis may have done the work, and the next command will not fare better. */
function isConnectionError(error: unknown): boolean {
  return /connection is closed|stream isn't writeable|max retries per request|\b(?:ECONN\w+|ETIMEDOUT|EPIPE|EHOST\w+|ENET\w+)\b/i.test(
    String(error)
  )
}

const TIMED_OUT = Symbol('timed out')

/** Stops waiting at the deadline. The work itself cannot be recalled from Redis. */
async function until<T>(deadline: number, work: Promise<T>): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), Math.max(0, deadline - Date.now()))
  })
  try {
    return await Promise.race([work, timeout])
  } finally {
    clearTimeout(timer)
  }
}

type Outcome = 'retried' | 'skipped' | 'failed' | 'unconfirmed'

async function retryJob(queue: Queue, jobId: string, opts: string | null) {
  try {
    // retry() needs only the id and options, so the payload stays in Redis.
    await Job.fromJSON(queue, { id: jobId, opts: opts ?? '{}' } as JobJsonRaw, jobId).retry()
    return { outcome: 'retried' as Outcome }
  } catch (error) {
    if (isNoLongerFailed(error)) return { outcome: 'skipped' as Outcome }
    const outcome: Outcome = isConnectionError(error) ? 'unconfirmed' : 'failed'
    return { outcome, error: String(error) }
  }
}

async function runRetries(
  queue: Queue,
  request: RetryRequest,
  deadline: number
): Promise<GroupRetryResult> {
  const requested = new Set(request.failures).size
  const result: GroupRetryResult = {
    requested,
    retried: 0,
    skipped: 0,
    failed: 0,
    unconfirmed: 0,
    remaining: requested,
    errors: [],
  }
  const count = (outcome: Outcome, jobs = 1) => {
    result[outcome] += jobs
    result.remaining -= jobs
  }
  if (Date.now() >= deadline) return result

  const client = await queue.client
  const failedKey = queue.toKey('failed')
  const search = await until(deadline, findFailures(queue, client, request))
  if (search === TIMED_OUT) return result
  const { found, sawAll } = search
  if (sawAll) count('skipped', requested - found.length)

  for (let start = 0; start < found.length; start += RETRY_BATCH_SIZE) {
    const batch = found.slice(start, start + RETRY_BATCH_SIZE)
    const checks = client.pipeline()
    for (const { jobId } of batch) {
      checks.zscore(failedKey, jobId)
      checks.hget(queue.toKey(jobId), 'opts')
    }
    let replies: unknown[] | typeof TIMED_OUT
    try {
      replies = await until(deadline, run(checks))
    } catch (error) {
      if (start === 0) throw error
      // Some jobs are already retried, so the counts matter more than the error.
      break
    }
    if (replies === TIMED_OUT || Date.now() >= deadline) break

    // The same time of failure means the same failure, and therefore the same reason.
    const checked = replies
    const current = batch.flatMap(({ jobId, failedAt }, index) => {
      const score = checked[index * 2]
      if (score === null || Number(score) !== failedAt) return []
      return [{ jobId, opts: checked[index * 2 + 1] as string | null }]
    })
    count('skipped', batch.length - current.length)

    const answers: Array<Awaited<ReturnType<typeof retryJob>>> = []
    const sent = current.map(async ({ jobId, opts }, index) => {
      answers[index] = await retryJob(queue, jobId, opts)
    })
    await until(deadline, Promise.all(sent))
    let connected = true
    for (let index = 0; index < current.length; index++) {
      const { outcome, error } = answers[index] ?? {
        outcome: 'unconfirmed' as Outcome,
        error: 'No answer from Redis in time',
      }
      count(outcome)
      if (outcome === 'unconfirmed') connected = false
      if (error && result.errors.length < MAX_REPORTED_ERRORS) {
        result.errors.push({ jobId: current[index].jobId, error })
      }
    }
    // A job that BullMQ refuses must not keep the jobs after it from their turn.
    if (!connected) break
  }
  return result
}

/** The last retry of each queue, to run them one after the other. */
const retries = new WeakMap<Queue, Promise<unknown>>()

/**
 * Retries exactly the requested failures. BullMQ's retry does not compare the time of the failure,
 * so requests for one queue take turns: the second one sees what became of the jobs of the first.
 */
export function retryFailures(
  queue: Queue,
  request: RetryRequest,
  timeLimitMs = RETRY_TIME_LIMIT_MS
): Promise<GroupRetryResult> {
  // Waiting for the turn counts too: the person waits for it as well.
  const deadline = Date.now() + timeLimitMs
  const previous = retries.get(queue) ?? Promise.resolve()
  const current = previous.then(() => runRetries(queue, request, deadline))
  const settled = current
    .catch(() => {})
    .then(() => {
      // A listing that is being read now still counts the retried jobs.
      loads.delete(queue)
      if (retries.get(queue) === settled) retries.delete(queue)
    })
  retries.set(queue, settled)
  return current
}
