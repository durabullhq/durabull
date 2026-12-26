import { createHash } from 'node:crypto'
import { Job, type JobJsonRaw, type Queue } from 'bullmq'
import { toFailurePattern } from './failure-pattern'

/**
 * Newest failed jobs one request looks at. A thousand show what is wrong right now, and cost
 * about 2,000 small reads and at most 2 MB of reasons.
 */
export const MAX_EXAMINED_JOBS = 1_000
export const MAX_GROUPS = 50
/** A reason can be megabytes long. Redis cuts it, so the rest is never sent. */
const MAX_REASON_BYTES = 2_048
const MAX_SHOWN_LENGTH = 300
const MAX_SHOWN_NAME_LENGTH = 200
/** Grouping is work on the event loop, so other requests get a turn after each batch. */
const READ_BATCH_SIZE = 100
const RETRY_BATCH_SIZE = 25
/** The browser gives up after 30 s, and would not learn what was retried. */
const RETRY_TIME_LIMIT_MS = 20_000
const MAX_REPORTED_ERRORS = 20

const READ_LONG_REASON = `return string.sub(redis.call('HGET', KEYS[1], 'failedReason') or '', 1, ${MAX_REASON_BYTES})`

/** The failures a result was made from, by the time they failed. */
export interface FailureWindow {
  newest: number
  oldest: number
  /** Several jobs can fail in the same millisecond. This one was the last to be examined. */
  oldestJobId: string
}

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
  window: FailureWindow | null
}

export interface GroupRetryResult {
  /** Jobs of the group that were still failed when the retry started. */
  matched: number
  retried: number
  /** Removed, retried or failed again by somebody else in the meantime. */
  skipped: number
  failed: number
  /** Not attempted, because Redis stopped answering or time ran out. */
  remaining: number
  errors: Array<{ jobId: string; error: string }>
}

interface FailedEntry {
  jobId: string
  failedAt: number
}

interface FailedJobReason extends FailedEntry {
  name: string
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

function getGroupId(name: string, pattern: string | null): string {
  return createHash('sha256')
    .update(JSON.stringify([name, pattern]))
    .digest('hex')
    .slice(0, 32)
}

function truncate(text: string, maxLength: number): string {
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text
}

/** A cut can go through an id or a character, and half of one would look like another cause. */
function dropPartialEnd(reason: string): string {
  const end = reason.lastIndexOf(' ')
  return `${end > 0 ? reason.slice(0, end) : reason.replace(/\uFFFD/g, '')}…`
}

async function readReasons(
  queue: Queue,
  client: RedisClient,
  entries: FailedEntry[]
): Promise<FailedJobReason[]> {
  const lengths = client.pipeline()
  for (const { jobId } of entries) lengths.hstrlen(queue.toKey(jobId), 'failedReason')
  const isLong = (await run(lengths)).map((length) => Number(length) > MAX_REASON_BYTES)

  // Two reads for every job, so that the replies can be told apart by position.
  const fields = client.pipeline()
  entries.forEach(({ jobId }, index) => {
    const key = queue.toKey(jobId)
    if (isLong[index]) {
      fields.hmget(key, 'name')
      fields.eval(READ_LONG_REASON, 1, key)
    } else {
      fields.hmget(key, 'name', 'failedReason')
    }
  })
  const replies = await run(fields)

  const jobs: FailedJobReason[] = []
  let next = 0
  entries.forEach((entry, index) => {
    const [name, shortReason] = replies[next++] as [string | null, string | null | undefined]
    const reason = isLong[index]
      ? dropPartialEnd(String(replies[next++] ?? ''))
      : (shortReason ?? null)
    // Removed since the list was read: BullMQ stores a name for every job.
    if (name === null) return
    const pattern = toFailurePattern(reason)
    jobs.push({ ...entry, name, reason, pattern, groupId: getGroupId(name, pattern) })
  })
  return jobs
}

/** Hands over the reasons in batches, so that only one batch is ever held in memory. */
async function* readInBatches(queue: Queue, client: RedisClient, entries: FailedEntry[]) {
  for (let start = 0; start < entries.length; start += READ_BATCH_SIZE) {
    yield await readReasons(queue, client, entries.slice(start, start + READ_BATCH_SIZE))
  }
}

export async function getFailedJobGroups(queue: Queue): Promise<FailedJobGroupsResult> {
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
  const last = entries.at(-1)

  const byId = new Map<string, FailedJobGroup>()
  let examined = 0
  for await (const jobs of readInBatches(queue, client, entries)) {
    for (const job of jobs) {
      examined++
      const group = byId.get(job.groupId)
      if (group) {
        group.count++
        group.firstSeen = job.failedAt
        continue
      }
      byId.set(job.groupId, {
        id: job.groupId,
        jobName: truncate(job.name, MAX_SHOWN_NAME_LENGTH),
        pattern: job.pattern && truncate(job.pattern, MAX_SHOWN_LENGTH),
        count: 1,
        firstSeen: job.failedAt,
        lastSeen: job.failedAt,
        example: {
          jobId: job.jobId,
          reason: job.pattern && truncate(job.reason ?? '', MAX_SHOWN_LENGTH),
        },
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
    window: last
      ? { newest: entries[0].failedAt, oldest: last.failedAt, oldestJobId: last.jobId }
      : null,
  }
}

/**
 * The jobs of a group that are failed now, oldest first. Only failures inside the window count:
 * a job that was retried and failed again has a newer time, so asking twice retries it once.
 */
export async function findGroupMembers(
  queue: Queue,
  groupId: string,
  window: FailureWindow
): Promise<FailedEntry[]> {
  const client = await queue.client
  const reply = await client.zrevrangebyscore(
    queue.toKey('failed'),
    window.newest,
    window.oldest,
    'WITHSCORES',
    'LIMIT',
    0,
    MAX_EXAMINED_JOBS
  )
  // Redis orders equal times by the bytes of the id. What comes after the last examined job was
  // never counted, so nobody has agreed to retry it.
  const lastId = Buffer.from(window.oldestJobId)
  const entries = parseEntries(reply).filter(
    ({ jobId, failedAt }) =>
      failedAt !== window.oldest || Buffer.compare(Buffer.from(jobId), lastId) >= 0
  )
  const members: FailedEntry[] = []
  for await (const jobs of readInBatches(queue, client, entries)) {
    for (const { groupId: id, jobId, failedAt } of jobs) {
      if (id === groupId) members.push({ jobId, failedAt })
    }
  }
  return members.reverse()
}

/** BullMQ's codes for "job does not exist" and "job is not in the failed state". */
function isNoLongerFailed(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code
  return code === -1 || code === -3
}

export async function retryFailedJobs(
  queue: Queue,
  members: FailedEntry[],
  timeLimitMs = RETRY_TIME_LIMIT_MS
): Promise<GroupRetryResult> {
  const client = await queue.client
  const failedKey = queue.toKey('failed')
  const deadline = Date.now() + timeLimitMs
  const result: GroupRetryResult = {
    matched: members.length,
    retried: 0,
    skipped: 0,
    failed: 0,
    remaining: members.length,
    errors: [],
  }

  const retry = async (jobId: string, opts: string | null) => {
    try {
      // retry() needs only the id and options, so the payload stays in Redis.
      await Job.fromJSON(queue, { id: jobId, opts: opts ?? '{}' } as JobJsonRaw, jobId).retry()
      result.retried++
      return true
    } catch (error) {
      if (isNoLongerFailed(error)) {
        result.skipped++
        return true
      }
      result.failed++
      if (result.errors.length < MAX_REPORTED_ERRORS) {
        result.errors.push({ jobId, error: String(error) })
      }
      return false
    }
  }

  for (let start = 0; start < members.length && Date.now() < deadline; start += RETRY_BATCH_SIZE) {
    const batch = members.slice(start, start + RETRY_BATCH_SIZE)
    const checks = client.pipeline()
    for (const { jobId } of batch) {
      checks.zscore(failedKey, jobId)
      checks.hget(queue.toKey(jobId), 'opts')
    }
    let replies: unknown[]
    try {
      replies = await run(checks)
    } catch (error) {
      if (start === 0) throw error
      // Some jobs are already retried, so the counts matter more than the error.
      break
    }

    // The same time of failure means the same failure, and therefore the same reason.
    const current = batch.flatMap(({ jobId, failedAt }, index) => {
      const score = replies[index * 2]
      if (score === null || Number(score) !== failedAt) return []
      return [{ jobId, opts: replies[index * 2 + 1] as string | null }]
    })
    result.skipped += batch.length - current.length
    const answered = await Promise.all(current.map(({ jobId, opts }) => retry(jobId, opts)))
    result.remaining -= batch.length
    if (answered.length > 0 && !answered.includes(true)) break
  }
  return result
}
