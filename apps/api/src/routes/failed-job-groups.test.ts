import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { type MinimalQueue, Scripts } from 'bullmq'
import { Hono } from 'hono'
import { FeatureNotEntitledError } from '../billing/errors'
import type { FailedJobGroupsResult, GroupRetryResult } from '../lib/failed-job-groups'

type StoredJob = { name: string; failedReason?: string; opts?: string; data?: string }
type Reply = [Error | null, unknown]

/**
 * Holds one queue and answers like Redis. BullMQ's own Job.retry() runs against it, so the tests
 * notice when a retry would stop working or read more than it should.
 */
class FakeRedis {
  jobs = new Map<string, StoredJob>()
  failed = new Map<string, number>()
  waiting: string[] = []
  commands: string[] = []
  pipelineSizes: number[] = []
  /** Runs before every pipeline, to change things in the middle of a request. */
  beforePipeline: (pipeline: number) => void = () => {}
  refuse: string | null = null
  retryError: Error | null = null
  retriesInFlight = 0
  maxRetriesInFlight = 0

  fail(id: string, reason: string | undefined, failedAt: number, name = 'send') {
    this.jobs.set(id, { name, failedReason: reason, opts: '{"attempts":3}', data: '{"card":4242}' })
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
      case 'zscore': {
        const score = this.failed.get(String(args[1]))
        return score === undefined ? null : String(score)
      }
      case 'hstrlen':
        return Buffer.byteLength(this.jobs.get(id)?.failedReason ?? '')
      case 'hget':
        return this.jobs.get(id)?.opts ?? null
      case 'hmget':
        return args.slice(1).map((field) => this.jobs.get(id)?.[field as 'name'] ?? null)
      case 'eval': {
        const jobId = String(args[2]).split(':').at(-1) ?? ''
        return Buffer.from(this.jobs.get(jobId)?.failedReason ?? '')
          .subarray(0, 2_048)
          .toString()
      }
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
            this.beforePipeline(this.pipelineSizes.length)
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

  /** What BullMQ's reprocessJob script does and returns. */
  async reprocessJob(args: string[]) {
    this.maxRetriesInFlight = Math.max(this.maxRetriesInFlight, ++this.retriesInFlight)
    await new Promise((resolve) => setTimeout(resolve, 0))
    this.retriesInFlight--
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

async function createApp() {
  const { default: routes } = await import('./jobs')
  const app = new Hono()
    .use('*', async (c, next) => {
      c.set('connectionId', 'connection')
      c.set('connectionUrl', 'redis://localhost:6379/0')
      c.set('connectionPrefix', '{app}:bull')
      c.set('organizationId', 'org')
      await next()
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

async function retryFirst(app: App, listing: FailedJobGroupsResult): Promise<GroupRetryResult> {
  const res = await requestRetry(app, { groupId: listing.groups[0].id, window: listing.window })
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
    Object.assign(redis, {
      [`reprocessJob:${version}`]: (args: string[]) => redis.reprocessJob(args),
    })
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
    expect(listing.window).toEqual({ newest: 500, oldest: 100, oldestJobId: '1' })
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
      window: null,
    })
  })

  it('examines only the newest 1,000 and never reads payloads', async () => {
    for (let i = 0; i < 2_500; i++) redis.fail(`job-${i}`, `Order ${i} not found`, i)

    const listing = await list(await createApp())

    expect(listing).toMatchObject({ examined: 1_000, total: 2_500, limited: true })
    expect(listing.window).toEqual({ newest: 2_499, oldest: 1_500, oldestJobId: 'job-1500' })
    expect(redis.commands.length).toBe(2_002)
    expect(redis.commands.some((command) => /hgetall|\bdata\b|returnvalue/.test(command))).toBe(
      false
    )
  })

  it('caps the list and sums up the rest', async () => {
    for (let i = 0; i < 60; i++) redis.fail(`job-${i}`, 'Failed', i, `name-${i}`)

    const listing = await list(await createApp())

    expect(listing.groups).toHaveLength(50)
    expect(listing.rest).toEqual({ groups: 10, jobs: 10 })
  })

  it('lets Redis cut long reasons and still groups them', async () => {
    redis.fail('1', `Bad body for 7 ${'é '.repeat(50_000)}`, 1)
    redis.fail('2', `Bad body for 12345 ${'é '.repeat(50_000)}`, 2)

    const { groups } = await list(await createApp())

    expect(groups).toHaveLength(1)
    expect(groups[0].example.reason?.length).toBeLessThanOrEqual(301)
    expect(groups[0].pattern).not.toContain('\uFFFD')
    expect(
      redis.commands.filter((c) => c.startsWith('hmget') && c.includes('failedReason'))
    ).toEqual([])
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
    redis.refuse = 'hmget'
    const app = await createApp()

    expect((await app.request('/emails/failed-groups')).status).toBe(500)
  })

  it('retries exactly one group, oldest first, a few at a time', async () => {
    for (let i = 0; i < 120; i++) redis.fail(`job-${i}`, `Order ${i} not found`, i)
    redis.fail('other', 'HTTP 503', 60)
    const app = await createApp()

    const result = await retryFirst(app, await list(app))

    expect(result).toEqual({
      matched: 120,
      retried: 120,
      skipped: 0,
      failed: 0,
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

    const [a, b] = await Promise.all([retryFirst(app, listing), retryFirst(app, listing)])

    expect(a.retried + b.retried).toBe(60)
    expect(a.failed + b.failed).toBe(0)
    expect(new Set(redis.waiting).size).toBe(redis.waiting.length)
  })

  it('does not retry a job again that failed again after the listing', async () => {
    redis.fail('1', 'HTTP 503', 1)
    redis.fail('2', 'HTTP 503', 2)
    const app = await createApp()
    const listing = await list(app)
    await retryFirst(app, listing)
    redis.fail('1', 'HTTP 503', 50)

    expect(await retryFirst(app, listing)).toMatchObject({ matched: 0, retried: 0 })
  })

  it('does not reach jobs the listing did not count, even in the same millisecond', async () => {
    for (let i = 0; i < 1_005; i++) {
      redis.fail(`job-${String(i).padStart(4, '0')}`, 'HTTP 503', 7)
    }
    const app = await createApp()
    const listing = await list(app)
    redis.failed.delete('job-1004')

    expect(await retryFirst(app, listing)).toMatchObject({ matched: 999, retried: 999 })
    expect([...redis.failed.keys()]).toEqual([
      'job-0000',
      'job-0001',
      'job-0002',
      'job-0003',
      'job-0004',
    ])
  })

  it('skips jobs that were removed, retried or failed anew just before their turn', async () => {
    for (const id of ['1', '2', '3', '4']) redis.fail(id, 'HTTP 503', Number(id))
    const app = await createApp()
    const listing = await list(app)
    const before = redis.pipelineSizes.length
    redis.beforePipeline = (n) => {
      // Two pipelines find the members, the third checks them again.
      if (n !== before + 3) return
      redis.jobs.delete('1')
      redis.failed.delete('1')
      redis.failed.delete('2')
      redis.fail('3', 'Card declined', 99)
    }

    expect(await retryFirst(app, listing)).toMatchObject({
      matched: 4,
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

  it('stops and says how many are left when no retry gets through', async () => {
    for (let i = 0; i < 60; i++) redis.fail(`job-${i}`, 'HTTP 503', i)
    const app = await createApp()
    const listing = await list(app)
    redis.retryError = new Error('Connection is closed.')

    const result = await retryFirst(app, listing)

    expect(result).toMatchObject({ matched: 60, retried: 0, failed: 25, remaining: 35 })
    expect(result.errors).toHaveLength(20)
  })

  it('keeps the counts when Redis fails halfway', async () => {
    for (let i = 0; i < 60; i++) redis.fail(`job-${i}`, 'HTTP 503', i)
    const app = await createApp()
    const listing = await list(app)
    const before = redis.pipelineSizes.length
    redis.beforePipeline = (n) => {
      if (n === before + 4) redis.refuse = 'zscore'
    }

    expect(await retryFirst(app, listing)).toMatchObject({ retried: 25, failed: 0, remaining: 35 })
  })

  it('stops at the time limit', async () => {
    const { retryFailedJobs } = await import('../lib/failed-job-groups')
    const { getQueue } = await import('../lib/redis')
    redis.fail('1', 'HTTP 503', 1)
    const queue = await getQueue('connection', 'redis://localhost', 'emails')

    expect(await retryFailedJobs(queue, [{ jobId: '1', failedAt: 1 }], 0)).toMatchObject({
      matched: 1,
      retried: 0,
      remaining: 1,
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
    const { groups, window } = await list(app)

    const many = await requestRetry(app, { groupId: groups[0].id, window })
    expect(many.status).toBe(403)
    expect(requireFeature).toHaveBeenCalledWith('org', 'jobs.bulk_recovery')
    expect(redis.waiting).toEqual([])

    const one = await requestRetry(app, { groupId: groups[1].id, window })
    expect(one.status).toBe(200)
    expect(redis.waiting).toEqual(['3'])
  })

  it('rejects a malformed request before it reads anything', async () => {
    const app = await createApp()
    const groupId = 'a'.repeat(32)
    const window = { newest: 2, oldest: 1, oldestJobId: '1' }
    for (const body of [
      {},
      { groupId },
      { groupId: 'nope', window },
      { groupId, window: { ...window, oldest: 3 } },
      { groupId, window: { ...window, newest: '+inf' } },
      { groupId, window: { newest: 2, oldest: 1 } },
    ]) {
      expect((await requestRetry(app, body)).status).toBe(400)
    }
    expect(redis.commands).toEqual([])
  })
})
