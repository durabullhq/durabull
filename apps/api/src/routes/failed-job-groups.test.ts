import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { type MinimalQueue, Scripts } from 'bullmq'
import { Hono } from 'hono'
import { FeatureNotEntitledError } from '../billing/errors'
import type {
  FailedJobGroup,
  FailedJobGroupsResult,
  GroupRetryResult,
} from '../lib/failed-job-groups'

type StoredJob = {
  name: string
  failedReason?: string
  opts?: string
  data?: string
  ats: string
}
type Reply = [Error | null, unknown]

/**
 * Holds one queue and answers like Redis. BullMQ's own Job.retry() runs against it, so the tests
 * notice when a retry would stop working or read more than it should. The scripts themselves are
 * tested in retry-failure.redis.test.ts.
 */
class FakeRedis {
  jobs = new Map<string, StoredJob>()
  failed = new Map<string, number>()
  waiting: string[] = []
  commands: string[] = []
  pipelineSizes: number[] = []
  /** Runs before every pipeline, to change things in the middle of a request. */
  beforePipeline: (pipeline: number) => void = () => {}
  /** Keeps the reply of a pipeline back until the promise settles. */
  holdPipeline: (pipeline: number) => Promise<void> | undefined = () => undefined
  /** Runs before the script that checks and retries a job. */
  beforeRetry: (jobId: string) => void = () => {}
  refuse: string | null = null
  retryError: Error | null = null
  retriesInFlight = 0
  maxRetriesInFlight = 0

  fail(id: string, reason: string | undefined, failedAt: number, name = 'send') {
    this.jobs.set(id, {
      name,
      failedReason: reason,
      opts: '{"attempts":3}',
      data: '{"card":4242}',
      ats: String(Number(this.jobs.get(id)?.ats ?? 0) + 1),
    })
    this.failed.set(id, failedAt)
  }

  private call(command: string, args: Array<string | number>): unknown {
    this.commands.push([command, ...args].join(' '))
    if (this.refuse === command) throw new Error(`NOPERM no permission to run '${command}'`)
    const id = String(args[0]).split(':').at(-1) ?? ''
    const newestFirst = [...this.failed].sort(
      ([a, x], [b, y]) => y - x || Buffer.compare(Buffer.from(b), Buffer.from(a))
    )
    const withScores = (entries: Array<[string, number]>) =>
      entries.flatMap(([member, score]) => [member, String(score)])
    switch (command) {
      case 'zcard':
        return this.failed.size
      case 'zrevrange':
        return withScores(newestFirst.slice(Number(args[1]), Number(args[2]) + 1))
      case 'zrevrangebyscore':
        return withScores(
          newestFirst
            .filter(([, score]) => score <= Number(args[1]) && score >= Number(args[2]))
            .slice(0, Number(args[6]))
        )
      // Options and run of a job
      case 'hmget': {
        const job = this.jobs.get(id)
        return [job?.opts ?? null, null, job?.ats ?? null, null]
      }
      // The script that reads names and reasons, cut in Redis
      case 'eval':
        return args.slice(2).map((key) => {
          const job = this.jobs.get(String(key).split(':').at(-1) ?? '')
          const reason = Buffer.from(job?.failedReason ?? '')
          const isLong = reason.length > 2_048
          return [
            this.runOf(job),
            job?.name ?? null,
            isLong ? reason.subarray(0, 1_536).toString() : (job?.failedReason ?? null),
            isLong ? reason.subarray(-512).toString() : null,
          ]
        })
      default:
        throw new Error(`Unexpected command ${command}`)
    }
  }

  zrevrangebyscore(...args: Array<string | number>) {
    return Promise.resolve(this.call('zrevrangebyscore', args))
  }

  pipeline() {
    const queued: Array<[string, Array<string | number>]> = []
    const pipeline: object = new Proxy(
      {},
      {
        get: (_, command: string) => {
          if (command !== 'exec') {
            return (...args: Array<string | number>) => {
              queued.push([command, args])
              return pipeline
            }
          }
          return async () => {
            this.pipelineSizes.push(queued.length)
            const pipelineNumber = this.pipelineSizes.length
            this.beforePipeline(pipelineNumber)
            await this.holdPipeline(pipelineNumber)
            return queued.map(([name, args]): Reply => {
              try {
                return [null, this.call(name, args)]
              } catch (error) {
                return [error as Error, undefined]
              }
            })
          }
        },
      }
    )
    return pipeline
  }

  private runOf(job: StoredJob | undefined) {
    return `:${job?.ats ?? ''}:`
  }

  /** ioredis keeps defined scripts here and makes a method of each. */
  scriptsSet: Record<string, { lua: string; numberOfKeys: number }> = {}

  /** Only the retry with the check in front is ever defined. */
  defineCommand(name: string) {
    Object.assign(this, {
      [name]: async (args: Array<string | number>) => {
        const [jobId, failedAt, run] = args.slice(-3)
        // Without the job and failed key, which come after the eight of BullMQ
        const own = [...args.slice(0, 8), ...args.slice(10, -3)].map(String)
        this.maxRetriesInFlight = Math.max(this.maxRetriesInFlight, ++this.retriesInFlight)
        await new Promise((resolve) => setTimeout(resolve, 0))
        this.retriesInFlight--
        this.beforeRetry(String(jobId))
        const same =
          this.failed.get(String(jobId)) === failedAt &&
          this.runOf(this.jobs.get(String(jobId))) === run
        return same ? this.reprocessJob(own) : -3
      },
    })
  }

  /** What BullMQ's reprocessJob script does and returns. */
  async reprocessJob(args: string[]) {
    if (this.retryError) throw this.retryError
    const jobId = args[8]
    if (!this.jobs.has(jobId)) return -1
    if (!this.failed.delete(jobId)) return -3
    this.waiting.push(jobId)
    return 1
  }
}

let redis: FakeRedis
let requireFeature: ReturnType<typeof mock>
/** What the last request reported to the activity log. */
let activity: unknown

async function createApp() {
  const { default: routes } = await import('./jobs')
  const app = new Hono()
    .use('*', async (c, next) => {
      c.set('connectionId', 'connection')
      c.set('connectionUrl', 'redis://localhost:6379/0')
      c.set('connectionPrefix', '{app}:bull')
      c.set('organizationId', 'org')
      await next()
      activity = c.get('activityNote')?.()
    })
    .route('/', routes)
  app.onError((error, c) =>
    c.json({ error: error.message }, error instanceof FeatureNotEntitledError ? 403 : 500)
  )
  return app
}

type App = Awaited<ReturnType<typeof createApp>>

async function list(app: App): Promise<FailedJobGroupsResult> {
  const res = await app.request('/emails/failed-groups')
  expect(res.status).toBe(200)
  return (await res.json()) as FailedJobGroupsResult
}

function requestRetry(app: App, body: unknown) {
  return app.request('/emails/failed-groups/retry', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

function toRequest({ failures, firstSeen, lastSeen }: FailedJobGroup) {
  return { failures, oldest: firstSeen, newest: lastSeen }
}

async function retryFirst(app: App, listing: FailedJobGroupsResult): Promise<GroupRetryResult> {
  const res = await requestRetry(app, toRequest(listing.groups[0]))
  expect(res.status).toBe(200)
  return (await res.json()) as GroupRetryResult
}

describe('failed job groups', () => {
  beforeEach(() => {
    redis = new FakeRedis()
    requireFeature = mock(async () => {})
    const toKey = (type: string) => `{app}:bull:emails:${type}`
    const queue = {
      name: 'emails',
      client: Promise.resolve(redis),
      opts: { prefix: '{app}:bull' },
      keys: Object.fromEntries(
        ['', 'events', 'wait', 'meta', 'paused', 'active', 'marker'].map((k) => [k, toKey(k)])
      ),
      toKey,
      qualifiedName: '{app}:bull:emails',
      redisVersion: '8.0.0',
    }
    // BullMQ puts its version into the name of the command.
    const { version } = new Scripts(queue as unknown as MinimalQueue) as unknown as {
      version: string
    }
    redis.scriptsSet[`reprocessJob:${version}`] = { lua: '', numberOfKeys: 8 }
    mock.module('../lib/redis', () => ({ getQueue: mock(async () => queue) }))
    mock.module('../billing/entitlements', () => ({ requireFeature }))
  })

  afterEach(() => {
    mock.restore()
  })

  it('groups by cause and job name, most frequent first', async () => {
    redis.fail('1', 'Order 11 not found', 100)
    redis.fail('2', 'HTTP 503', 200)
    redis.fail('3', 'Order 12 not found', 300)
    redis.fail('4', 'Order 13 not found', 400)
    redis.fail('5', 'Order 14 not found', 500, 'render')

    const listing = await list(await createApp())

    expect(listing.groups.map((g) => [g.jobName, g.pattern, g.count])).toEqual([
      ['send', 'Order <n> not found', 3],
      ['render', 'Order <n> not found', 1],
      ['send', 'HTTP 503', 1],
    ])
    expect(listing.groups[0]).toMatchObject({
      firstSeen: 100,
      lastSeen: 400,
      example: { jobId: '4', reason: 'Order 13 not found' },
    })
    expect(listing).toMatchObject({ examined: 5, total: 5, limited: false })
    expect(listing.groups.map((g) => new Set(g.failures).size)).toEqual([3, 1, 1])
  })

  it('gives jobs without a reason a group of their own', async () => {
    redis.fail('1', undefined, 1)
    redis.fail('2', '', 2)
    redis.fail('3', 'null', 3)

    const { groups } = await list(await createApp())

    expect(groups.map((g) => [g.pattern, g.count, g.example.reason])).toEqual([
      [null, 2, null],
      ['null', 1, 'null'],
    ])
  })

  it('answers for a queue without failed jobs', async () => {
    expect(await list(await createApp())).toEqual({
      groups: [],
      rest: { groups: 0, jobs: 0 },
      examined: 0,
      total: 0,
      limited: false,
    })
  })

  it('examines only the newest 1,000 and never reads payloads', async () => {
    for (let i = 0; i < 2_500; i++) redis.fail(`job-${i}`, `Order ${i} not found`, i)

    const listing = await list(await createApp())

    expect(listing).toMatchObject({ examined: 1_000, total: 2_500, limited: true })
    expect(listing.groups[0]).toMatchObject({ count: 1_000, firstSeen: 1_500, lastSeen: 2_499 })
    expect(redis.commands.length).toBe(102)
    expect(redis.commands.some((command) => /hgetall|'data'|returnvalue/.test(command))).toBe(false)
  })

  it('caps the list and sums up the rest', async () => {
    for (let i = 0; i < 60; i++) redis.fail(`job-${i}`, 'Failed', i, `name-${i}`)

    const listing = await list(await createApp())

    expect(listing.groups).toHaveLength(50)
    expect(listing.rest).toEqual({ groups: 10, jobs: 10 })
  })

  it('groups long reasons by their start and end, and shows both', async () => {
    const body = 'some words '.repeat(5_000)
    redis.fail('1', `Bad body for 7: "${body}" of order 5: too large`, 1)
    redis.fail('2', `Bad body for 1234567: "${body}" of order 881234: too large`, 2)
    redis.fail('3', `Bad body for 8: "${body}" of order 6: not signed`, 3)

    const { groups } = await list(await createApp())

    expect(groups.map((g) => g.count)).toEqual([2, 1])
    for (const [group, end] of [
      [groups[0], 'too large'],
      [groups[1], 'not signed'],
    ] as const) {
      expect(group.pattern).toStartWith('Bad body for <n>: "some')
      expect(group.pattern).toEndWith(`of order <n>: ${end}`)
      expect(group.example.reason).toStartWith('Bad body for')
      expect(group.example.reason).toEndWith(end)
      expect(group.example.reason?.length).toBeLessThan(460)
    }
  })

  it('never cuts a character in half', async () => {
    for (const text of ['é '.repeat(5_000), 'é'.repeat(5_000), `x${'é'.repeat(5_000)}`]) {
      redis.fail('1', text, 1)
      const [group] = (await list(await createApp())).groups
      expect(`${group.pattern}${group.example.reason}`).not.toContain('\uFFFD')
    }
  })

  it('reads once for everybody who opens the view at the same moment', async () => {
    for (let i = 0; i < 300; i++) redis.fail(`job-${i}`, 'HTTP 503', i)
    const app = await createApp()

    const listings = await Promise.all(Array.from({ length: 20 }, () => list(app)))

    expect(listings.every((listing) => listing.examined === 300)).toBe(true)
    expect(redis.commands.length).toBe(32)
    await list(app)
    expect(redis.commands.length).toBe(64)
  })

  it('does not hand out a listing from before a retry', async () => {
    for (let i = 0; i < 300; i++) redis.fail(`job-${i}`, 'HTTP 503', i)
    const app = await createApp()
    const listing = await list(app)
    let release = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const first = redis.pipelineSizes.length + 1
    redis.holdPipeline = (n) => (n === first + 1 ? held : undefined)

    const old = list(app)
    while (redis.pipelineSizes.length < first + 1) await new Promise((r) => setTimeout(r, 0))
    await retryFirst(app, listing)
    expect(await list(app)).toMatchObject({ total: 0 })
    release()
    expect(await old).toMatchObject({ total: 300 })
  })

  it('leaves out a job that was removed while it was reading', async () => {
    redis.fail('1', 'HTTP 503', 1)
    redis.fail('2', 'HTTP 503', 2)
    redis.beforePipeline = (n) => {
      if (n === 2) redis.jobs.delete('2')
    }

    const listing = await list(await createApp())

    expect(listing).toMatchObject({ examined: 1, limited: false })
    expect(listing.groups[0]).toMatchObject({ count: 1, example: { jobId: '1' } })
  })

  it('reports a refused read instead of calling it a missing reason', async () => {
    redis.fail('1', 'HTTP 503', 1)
    redis.refuse = 'eval'
    const app = await createApp()

    expect((await app.request('/emails/failed-groups')).status).toBe(500)
  })

  it('retries exactly one group, oldest first, a few at a time', async () => {
    for (let i = 0; i < 120; i++) redis.fail(`job-${i}`, `Order ${i} not found`, i)
    redis.fail('other', 'HTTP 503', 60)
    const app = await createApp()

    const result = await retryFirst(app, await list(app))

    expect(result).toEqual({
      requested: 120,
      retried: 120,
      skipped: 0,
      failed: 0,
      unconfirmed: 0,
      remaining: 0,
      errors: [],
    })
    expect([...redis.failed.keys()]).toEqual(['other'])
    expect(redis.waiting.slice(0, 2)).toEqual(['job-0', 'job-1'])
    expect(redis.maxRetriesInFlight).toBe(25)
  })

  it('retries every job once when it is asked twice at the same time', async () => {
    for (let i = 0; i < 60; i++) redis.fail(`job-${i}`, 'HTTP 503', i)
    const app = await createApp()
    const listing = await list(app)

    const results = await Promise.all([retryFirst(app, listing), retryFirst(app, listing)])

    expect(results.reduce((sum, r) => sum + r.retried, 0)).toBe(60)
    expect(results.reduce((sum, r) => sum + r.skipped, 0)).toBe(60)
    expect(redis.waiting).toHaveLength(60)
  })

  it('does not retry a new failure when two requests overlap and a job fails at once', async () => {
    for (let i = 0; i < 30; i++) redis.fail(`job-${i}`, 'HTTP 503', i)
    const app = await createApp()
    const listing = await list(app)
    const reprocess = redis.reprocessJob.bind(redis)
    redis.reprocessJob = async (args) => {
      const answer = await reprocess(args)
      redis.fail(args[8], 'HTTP 503', 1_000)
      return answer
    }

    await Promise.all([retryFirst(app, listing), retryFirst(app, listing)])

    expect(redis.waiting).toHaveLength(30)
    expect(redis.failed.size).toBe(30)
  })

  it('does not retry a failure that came after the listing, whatever its time', async () => {
    redis.fail('1', 'HTTP 503', 1)
    redis.fail('2', 'HTTP 503', 9)
    const app = await createApp()
    const listing = await list(app)
    await retryFirst(app, listing)
    // A worker whose clock is behind reports a time inside the listing.
    redis.fail('1', 'HTTP 503', 5)
    redis.fail('3', 'HTTP 503', 5)

    expect(await retryFirst(app, listing)).toMatchObject({ requested: 2, retried: 0, skipped: 2 })
    expect(redis.waiting).toEqual(['1', '2'])
  })

  it('leaves a job alone that failed again in the same millisecond', async () => {
    redis.fail('1', 'HTTP 503', 1)
    const app = await createApp()
    const listing = await list(app)
    redis.fail('1', 'HTTP 503', 1)

    expect(await retryFirst(app, listing)).toMatchObject({ retried: 0, skipped: 1 })
    expect(redis.waiting).toEqual([])
  })

  it('leaves a job alone that failed again between the last look and the retry', async () => {
    redis.fail('1', 'HTTP 503', 1)
    redis.fail('2', 'HTTP 503', 2)
    const app = await createApp()
    const listing = await list(app)
    redis.beforeRetry = (jobId) => {
      if (jobId === '1') redis.fail('1', 'Card declined', 99)
    }

    expect(await retryFirst(app, listing)).toMatchObject({ retried: 1, skipped: 1, failed: 0 })
    expect(redis.waiting).toEqual(['2'])
  })

  it('does not reach jobs the listing did not count, even in the same millisecond', async () => {
    for (let i = 0; i < 1_005; i++) {
      redis.fail(`job-${String(i).padStart(4, '0')}`, 'HTTP 503', 7)
    }
    const app = await createApp()
    const listing = await list(app)
    redis.failed.delete('job-1004')

    expect(await retryFirst(app, listing)).toMatchObject({
      requested: 1_000,
      retried: 999,
      skipped: 1,
    })
    expect([...redis.failed.keys()]).toEqual([
      'job-0000',
      'job-0001',
      'job-0002',
      'job-0003',
      'job-0004',
    ])
  })

  it('does not call a job gone that it could not look for', async () => {
    redis.fail('a', 'HTTP 503', 7)
    const app = await createApp()
    const listing = await list(app)
    for (let i = 0; i < 2_000; i++) redis.fail(`b-${i}`, 'HTTP 503', 7)

    expect(await retryFirst(app, listing)).toMatchObject({ retried: 0, skipped: 0, remaining: 1 })
  })

  it('skips jobs that were removed, retried or failed anew just before their turn', async () => {
    for (const id of ['1', '2', '3', '4']) redis.fail(id, 'HTTP 503', Number(id))
    const app = await createApp()
    const listing = await list(app)
    const before = redis.pipelineSizes.length
    redis.beforePipeline = (n) => {
      if (n !== before + 1) return
      redis.jobs.delete('1')
      redis.failed.delete('1')
      redis.failed.delete('2')
      redis.fail('3', 'Card declined', 99)
    }

    expect(await retryFirst(app, listing)).toMatchObject({
      requested: 4,
      retried: 1,
      skipped: 3,
      failed: 0,
      remaining: 0,
    })
    expect(redis.waiting).toEqual(['4'])
  })

  it('counts a job as skipped when BullMQ finds it gone', async () => {
    redis.fail('1', 'HTTP 503', 1)
    redis.fail('2', 'HTTP 503', 2)
    const app = await createApp()
    const listing = await list(app)
    const reprocess = redis.reprocessJob.bind(redis)
    redis.reprocessJob = async (args) => (args[8] === '1' ? -3 : reprocess(args))

    expect(await retryFirst(app, listing)).toMatchObject({ retried: 1, skipped: 1, failed: 0 })
  })

  it('stops when the connection is lost, and does not claim to know what happened', async () => {
    for (let i = 0; i < 60; i++) redis.fail(`job-${i}`, 'HTTP 503', i)
    const app = await createApp()
    const listing = await list(app)
    redis.retryError = new Error('Connection is closed.')

    const result = await retryFirst(app, listing)

    expect(result).toMatchObject({ retried: 0, failed: 0, unconfirmed: 25, remaining: 35 })
    // The activity log must not call jobs failed that were never tried.
    expect(activity).toEqual({ count: 0, detail: { statuses: ['failed'], unfinished: 60 } })
    expect(result.errors).toHaveLength(20)
  })

  it('goes on after jobs that BullMQ refuses', async () => {
    for (let i = 0; i < 60; i++) redis.fail(`job-${i}`, 'HTTP 503', i)
    const app = await createApp()
    const listing = await list(app)
    const reprocess = redis.reprocessJob.bind(redis)
    redis.reprocessJob = async (args) => {
      if (Number(args[8].slice(4)) < 30) throw new Error('ERR user script: bad options')
      return reprocess(args)
    }

    expect(await retryFirst(app, listing)).toMatchObject({ retried: 30, failed: 30, remaining: 0 })
  })

  it('keeps the counts when Redis fails halfway', async () => {
    for (let i = 0; i < 60; i++) redis.fail(`job-${i}`, 'HTTP 503', i)
    const app = await createApp()
    const listing = await list(app)
    const before = redis.pipelineSizes.length
    redis.beforePipeline = (n) => {
      if (n === before + 2) redis.refuse = 'hmget'
    }

    expect(await retryFirst(app, listing)).toMatchObject({ retried: 25, failed: 0, remaining: 35 })
  })

  describe('time limit', () => {
    async function retryWithin(timeLimitMs: number) {
      const { getFailedJobGroups, retryFailures } = await import('../lib/failed-job-groups')
      const { getQueue } = await import('../lib/redis')
      const queue = await getQueue('connection', 'redis://localhost', 'emails')
      const { groups } = await getFailedJobGroups(queue)
      return { retry: () => retryFailures(queue, toRequest(groups[0]), timeLimitMs) }
    }
    const never = new Promise<never>(() => {})

    beforeEach(() => {
      for (let i = 0; i < 60; i++) redis.fail(`job-${i}`, 'HTTP 503', i)
    })

    it('attempts nothing when there is no time left', async () => {
      const { retry } = await retryWithin(0)
      expect(await retry()).toMatchObject({ retried: 0, unconfirmed: 0, remaining: 60 })
      expect(redis.waiting).toEqual([])
    })

    it('does not send retries after a check that answered too late', async () => {
      const { retry } = await retryWithin(50)
      const before = redis.pipelineSizes.length
      redis.holdPipeline = (n) => (n === before + 1 ? never : undefined)
      expect(await retry()).toMatchObject({ retried: 0, unconfirmed: 0, remaining: 60 })
      expect(redis.waiting).toEqual([])
    })

    it('tells retries without an answer from jobs it never attempted', async () => {
      const { retry } = await retryWithin(50)
      const reprocess = redis.reprocessJob.bind(redis)
      redis.reprocessJob = (args) => (args[8] === 'job-3' ? never : reprocess(args))
      expect(await retry()).toMatchObject({ retried: 24, unconfirmed: 1, remaining: 35 })
    })
  })

  it('asks for bulk recovery only when the group has more than one job', async () => {
    requireFeature.mockImplementation(async () => {
      throw new FeatureNotEntitledError('jobs.bulk_recovery')
    })
    redis.fail('1', 'HTTP 503', 1)
    redis.fail('2', 'HTTP 503', 2)
    redis.fail('3', 'Card declined', 3)
    const app = await createApp()
    const { groups } = await list(app)

    const many = await requestRetry(app, toRequest(groups[0]))
    expect(many.status).toBe(403)
    expect(requireFeature).toHaveBeenCalledWith('org', 'jobs.bulk_recovery')
    expect(redis.waiting).toEqual([])

    const one = await requestRetry(app, toRequest(groups[1]))
    expect(one.status).toBe(200)
    expect(redis.waiting).toEqual(['3'])
  })

  it('rejects a malformed request before it reads anything', async () => {
    const app = await createApp()
    const failure = 'a'.repeat(16)
    const valid = { failures: [failure], oldest: 1, newest: 2 }
    for (const body of [
      {},
      { ...valid, failures: [] },
      { ...valid, failures: ['nope'] },
      { ...valid, failures: Array(1_001).fill(failure) },
      { ...valid, oldest: 3 },
      { ...valid, newest: '+inf' },
      { failures: [failure], newest: 2 },
    ]) {
      expect((await requestRetry(app, body)).status).toBe(400)
    }
    expect(redis.commands).toEqual([])
  })
})
