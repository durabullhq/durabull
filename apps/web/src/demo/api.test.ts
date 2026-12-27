import { describe, expect, it } from 'vitest'
import type { GetJobResponse, QueueNativeMetricsResponse } from '@/hooks/use-queues'
import { createDemoApi, DEMO_REFUSAL } from './api'

const START = Date.parse('2026-03-04T05:06:07Z')

function setup(start = START) {
  let now = start
  const api = createDemoApi(() => now)
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await api(
      new Request(`http://localhost/api${path}`, {
        method,
        ...(body === undefined
          ? {}
          : { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }),
      })
    )
    // biome-ignore lint/suspicious/noExplicitAny: each test knows the answer it asked for
    return { status: response.status, body: (await response.json()) as any }
  }
  return {
    get: (path: string) => call('GET', path),
    send: call,
    pass: (ms: number) => {
      now += ms
    },
  }
}

const RECEIPTS = '/c/demo-redis/queues/email%3Areceipts'
const JOB = `${RECEIPTS}/jobs/job-1042`
const IMAGES = '/c/demo-redis/queues/image%3Aresize'
const INVOICES = '/c/demo-redis/queues/billing%3Ainvoices'
const PAGES = [
  '/connections',
  '/c/demo-redis/queues',
  `${RECEIPTS}/jobs?status=failed`,
  `${JOB}/stacktraces`,
  '/c/demo-redis/metrics?windowMinutes=1440',
  '/c/demo-redis/metrics/redis-health?windowMinutes=1440',
  '/c/demo-redis/workers',
  '/c/demo-redis/scheduled-jobs',
  '/alerts/events',
  `${RECEIPTS}/failed-groups`,
  `${RECEIPTS}/history?windowMinutes=1440`,
  '/c/demo-redis/metrics/queue-history?windowMinutes=10080&compare=true',
]

describe('demo data', () => {
  it('is the same every time, and only moves with the clock', async () => {
    const day = 24 * 60 * 60 * 1000
    const [first, again, later] = [setup(), setup(), setup(START + day)]
    for (const path of PAGES) {
      const answer = await first.get(path)
      expect(answer.status, path).toBe(200)
      expect(await again.get(path), path).toEqual(answer)
    }
    const failed = async (api: typeof first) => (await api.get(JOB)).body.finishedOn as number
    expect((await failed(later)) - (await failed(first))).toBe(day)
    expect(START - (await failed(first))).toBeLessThan(60 * 60 * 1000)
    expect(START - (await failed(first))).toBeGreaterThan(0)
  })

  it('tells one story: the queue, its jobs, the chart and the alert agree', async () => {
    const { get } = setup()
    const failed = (await get(`${RECEIPTS}/jobs?status=failed`)).body
    const queue = (await get(RECEIPTS)).body
    const metrics = (await get(`${RECEIPTS}/metrics?windowMinutes=60`))
      .body as QueueNativeMetricsResponse
    const [alert] = (await get('/alerts/events')).body.events
    expect(failed.total).toBe(7)
    expect(queue.jobCounts.failed).toBe(7)
    expect(metrics.series.totals.failedInWindow).toBe(7)
    expect(alert).toMatchObject({ status: 'firing', context: { failureCount: 7 } })
    expect(Date.parse(alert.firedAt)).toBeGreaterThanOrEqual(failed.jobs[0].finishedOn)
  })

  it('never contains a secret or a reachable address', async () => {
    const { get } = setup()
    for (const path of PAGES) {
      const text = JSON.stringify((await get(path)).body)
      const emails = text.match(/[\w.]+@[\w.-]+/g) ?? []
      expect(emails.filter((email) => !/@example\.(com|org)$/.test(email))).toEqual([])
      expect(text).not.toMatch(/rediss?:\/\/(?!localhost)/)
    }
  })
})

describe('demo actions', () => {
  it('retries a failed job, which then runs and completes', async () => {
    const { get, send, pass } = setup()
    const status = async () => ((await get(JOB)).body as GetJobResponse).status
    expect(await status()).toBe('failed')
    expect((await send('POST', `${JOB}/retry`, {})).body).toEqual({ success: true })
    expect(await status()).toBe('waiting')
    pass(1500)
    expect(await status()).toBe('active')
    pass(3000)
    expect(await status()).toBe('completed')
    expect((await get(RECEIPTS)).body.jobCounts.failed).toBe(6)
    expect((await send('POST', `${JOB}/retry`, {})).status).toBe(409)
  })

  it('groups the failures of a queue and retries one group', async () => {
    const { get, send } = setup()
    const { groups, total } = (await get(`${RECEIPTS}/failed-groups`)).body
    expect(total).toBe(7)
    expect(groups).toHaveLength(1)
    expect(groups[0]).toMatchObject({ count: 7, example: { jobId: 'job-1042' } })
    const request = {
      failures: groups[0].failures,
      oldest: groups[0].firstSeen,
      newest: groups[0].lastSeen,
    }
    const path = `${RECEIPTS}/failed-groups/retry`
    expect((await send('POST', path, request)).body).toMatchObject({ requested: 7, retried: 7 })
    expect((await get(`${RECEIPTS}/failed-groups`)).body.groups).toEqual([])
    expect((await send('POST', path, request)).body).toMatchObject({ retried: 0, skipped: 7 })
  })

  it('has a history for one queue and for all, with an earlier week to compare', async () => {
    const { get } = setup()
    const one = (await get(`${RECEIPTS}/history?windowMinutes=60`)).body
    expect(one.series).toHaveLength(12)
    const failed = one.series.reduce(
      (sum: number, point: { failedPerMinute: number }) => sum + point.failedPerMinute * 5,
      0
    )
    expect(Math.round(failed)).toBe(7)
    const all = (await get('/c/demo-redis/metrics/queue-history?windowMinutes=1440&compare=true'))
      .body
    expect(all.coverage.queueCount).toBe(6)
    expect(all.previous.series).toHaveLength(all.series.length)
  })

  it('records a paused queue as the real sampler does', async () => {
    const { get } = setup()
    const invoices = '/c/demo-redis/queues/billing%3Ainvoices'
    const { series } = (await get(`${invoices}/history?windowMinutes=1440`)).body
    const last = series.at(-1)
    expect(last.waiting).toBeGreaterThan(0)
    expect(last.completedPerMinute).toBe(0)
    expect(series[0].completedPerMinute).toBeGreaterThan(0)
    expect(last.oldestWaitingSeconds - series.at(-2).oldestWaitingSeconds).toBe(300)
  })

  it('holds jobs back while the queue is paused', async () => {
    const { get, send, pass } = setup()
    await send('POST', `${RECEIPTS}/pause`)
    await send('POST', `${JOB}/retry`, {})
    pass(60_000)
    expect((await get(JOB)).body.status).toBe('waiting')
    const held = (await get(`${RECEIPTS}/jobs?status=paused&jobId=job-1042`)).body.jobs
    expect(held).toHaveLength(1)
    await send('POST', `${RECEIPTS}/resume`)
    expect((await get(JOB)).body.status).toBe('waiting')
    pass(5000)
    expect((await get(JOB)).body.status).toBe('completed')
  })

  it('adds and removes jobs', async () => {
    const { get, send } = setup()
    const added = await send('POST', `${RECEIPTS}/jobs`, { name: 'send-receipt', data: { a: 1 } })
    const path = `${RECEIPTS}/jobs/${added.body.jobId}`
    expect((await get(path)).body).toMatchObject({ name: 'send-receipt', data: { a: 1 } })
    await send('POST', `${RECEIPTS}/jobs/remove`, { jobIds: [added.body.jobId] })
    expect((await get(path)).status).toBe(404)
  })

  it('acknowledges and resolves an alert once', async () => {
    const { get, send } = setup()
    const path = '/alerts/events/demo-incident'
    expect((await send('POST', `${path}/acknowledge`)).status).toBe(200)
    expect((await send('POST', `${path}/acknowledge`)).status).toBe(409)
    expect((await send('POST', `${path}/resolve`)).body.event.status).toBe('resolved')
    const { connections } = (await get('/alerts/summary')).body
    // Like the real summary, a connection without open alerts is left out.
    expect(connections).toEqual([])
  })

  it('explains what it cannot do instead of failing strangely', async () => {
    const { send } = setup()
    for (const [method, path] of [
      ['POST', '/connections'],
      ['DELETE', '/connections/demo-redis'],
      ['PUT', '/something/new'],
    ]) {
      const { status, body } = await send(method, path, {})
      expect([status, body.error], path).toEqual([403, DEMO_REFUSAL])
    }
  })

  it('answers 404 for what does not exist', async () => {
    const { get } = setup()
    for (const path of [
      '/c/nope/queues',
      '/c/demo-redis/queues/nope',
      `${RECEIPTS}/jobs/nope`,
      '/c/demo-redis/scheduled-jobs/queue/email%3Areceipts/nope',
      '/nope',
      '/c/demo-redis/queues/%E0%A4%A',
    ]) {
      expect((await get(path)).status, path).toBe(404)
    }
  })
})

type Demo = ReturnType<typeof setup>
type Row = { id: string; status: string } & Record<string, unknown>
const HOUR = 60 * 60_000

const rows = async ({ get }: Demo, queue: string, status: string) =>
  (await get(`${queue}/jobs?status=${status}&pageSize=100`)).body.jobs as Row[]
const ids = async (demo: Demo, queue: string, status: string) =>
  (await rows(demo, queue, status)).map((job) => job.id)
const counts = async ({ get }: Demo, queue: string) => (await get(queue)).body.jobCounts
const purge = ({ send }: Demo, path: string, name: string, statuses: string[], keep = 0) =>
  send('POST', `${path}/purge`, { confirmName: name, statuses, keepMostRecent: keep })

/** Everything a visitor can look at on one connection. */
async function snapshot({ get }: Demo, connection: string) {
  const root = `/c/${connection}`
  const { queues } = (await get(`${root}/queues`)).body
  const paths = [
    '/queues',
    '/workers',
    '/scheduled-jobs',
    '/metrics?detailed=1',
    '/redis-keys/search',
    '/alerts/rules',
    '/alerts/events',
    ...queues.map((queue: { name: string }) => `/queues/${encodeURIComponent(queue.name)}/jobs`),
  ]
  return Promise.all(paths.map(async (path) => (await get(root + path)).body))
}

describe('demo actions change what the real API would change', () => {
  it('keeps the two connections apart', async () => {
    const demo = setup()
    const before = await snapshot(demo, 'demo-staging')
    const production = await snapshot(demo, 'demo-redis')
    const { get, send } = demo
    const key = '/c/demo-redis/redis-keys/feature-flags'
    expect((await send('DELETE', key)).body).toEqual({ success: true, deleted: 1 })
    expect((await send('DELETE', key)).body).toEqual({ success: false, deleted: 0 })
    expect((await get('/c/demo-redis/redis-keys/value/feature-flags')).status).toBe(404)
    expect((await get('/c/demo-staging/redis-keys/value/feature-flags')).status).toBe(200)
    await send('POST', `${RECEIPTS}/pause`)
    await send('POST', `${RECEIPTS}/jobs/retry`, { statuses: ['all'] })
    await send('POST', `${IMAGES}/obliterate`)
    await send('PUT', `${RECEIPTS}/flow-controls`, { globalConcurrency: 1 })
    await send('DELETE', '/c/demo-redis/scheduled-jobs/queue/email%3Areceipts/daily-summary')
    await send('DELETE', '/c/demo-redis/alerts/rules/demo-rule')
    expect(await snapshot(demo, 'demo-staging')).toEqual(before)
    expect(await snapshot(demo, 'demo-redis')).not.toEqual(production)
    expect((await get('/c/nope/redis-keys/search')).status).toBe(404)
    const staging = '/c/demo-staging/alerts/events'
    expect((await send('POST', `${staging}/demo-incident/resolve`)).status).toBe(404)
    expect((await send('POST', `${staging}/demo-incident/acknowledge`)).status).toBe(404)
  })

  it('keeps the jobs that were touched last, as the real purge does', async () => {
    const demo = setup()
    const oldest = (await ids(demo, RECEIPTS, 'failed')).at(-1) as string
    await demo.send('POST', `${RECEIPTS}/jobs/${oldest}/retry`, {})
    demo.pass(10_000)
    const result = await purge(demo, RECEIPTS, 'email:receipts', ['completed', 'failed'], 1)
    expect(result.body).toMatchObject({ keptMostRecent: 1, totalRemoved: 426 })
    expect(await ids(demo, RECEIPTS, 'completed')).toEqual([oldest])
    expect(await ids(demo, RECEIPTS, 'failed')).toEqual([])
    expect(result.body.removedJobIdsSample).toHaveLength(100)
  })

  it('purges only what the real API can remove, and only for the right name', async () => {
    const demo = setup()
    expect((await purge(demo, RECEIPTS, 'email', ['failed'])).status).toBe(400)
    expect((await counts(demo, RECEIPTS)).failed).toBe(7)
    // A worker holds the active jobs; a scheduler holds its next run.
    const all = await purge(demo, RECEIPTS, 'email:receipts', ['all'])
    expect(all.body.removedByStatus).toMatchObject({ active: 0, delayed: 4, failed: 7 })
    expect(await counts(demo, RECEIPTS)).toMatchObject({ active: 6, delayed: 1, completed: 0 })
    const refused = await purge(demo, IMAGES, 'image:resize', ['active'], 1)
    expect(refused.status).toBe(409)
    expect(refused.body.error).toMatch(/Failed to remove active job .* locked/)
  })

  it('returns the full history for ALL, and marks a window it cannot fill', async () => {
    const { get } = setup()
    const metrics = async (query: string) =>
      (await get(`${RECEIPTS}/metrics?${query}`)).body as QueueNativeMetricsResponse
    const all = await metrics('start=0&end=-1')
    expect(all.series.points).toHaveLength(1440)
    expect(all.range).toMatchObject({
      start: 0,
      end: -1,
      requestedWindowMinutes: null,
      requestedWindowCoverage: null,
      retainedPoints: 1440,
    })
    const hour = await metrics('windowMinutes=60')
    expect(hour.series.points).toEqual(all.series.points.slice(-60))
    expect(hour.range).toMatchObject({ start: 0, end: 59, requestedWindowCoverage: 1 })
    expect(hour.series.totals.completedLifetime).toBe(all.series.totals.completedLifetime)
    expect((await metrics('')).series.points).toHaveLength(360)
    expect((await metrics('windowMinutes=2880')).range.requestedWindowCoverage).toBe(0.5)
    expect((await get(`${RECEIPTS}/metrics?start=-1`)).status).toBe(400)
  })

  it('runs a delayed job now instead of adding another', async () => {
    const demo = setup()
    const before = await counts(demo, RECEIPTS)
    const [first] = await ids(demo, RECEIPTS, 'delayed')
    const invoke = (jobIds: string[], jobData?: unknown) =>
      demo.send('POST', `${RECEIPTS}/jobs/invoke`, { jobIds, jobData })
    // Only delayed jobs can be promoted; others are skipped, not copied.
    expect((await invoke(['job-1042', 'nope'])).body).toEqual({ success: 0, failed: 0, errors: [] })
    expect(await counts(demo, RECEIPTS)).toEqual(before)
    expect((await invoke([first], { edited: true })).body.success).toBe(1)
    expect(await counts(demo, RECEIPTS)).toEqual({
      ...before,
      delayed: before.delayed - 1,
      waiting: before.waiting + 1,
    })
    const job = async () => (await demo.get(`${RECEIPTS}/jobs/${first}`)).body
    expect(await job()).toMatchObject({ status: 'waiting', delay: 0, data: { edited: true } })
    demo.pass(5000)
    expect((await job()).status).toBe('completed')
  })

  it('says a queue is maxed everywhere, and only while it is', async () => {
    const demo = setup()
    const metrics = async () => (await demo.get(`${IMAGES}/metrics?windowMinutes=60`)).body
    const fleet = async () =>
      (await demo.get('/c/demo-redis/metrics?detailed=1')).body.metrics.find(
        (item: QueueNativeMetricsResponse) => item.queueName === 'image:resize'
      )
    expect((await demo.get(`${IMAGES}/flow-controls`)).body.isMaxed).toBe(true)
    expect((await metrics()).queue.isMaxed).toBe(true)
    expect((await fleet()).queue.isMaxed).toBe(true)
    // A full queue makes room for the next job; it never runs more than its limit.
    await demo.send('POST', `${IMAGES}/jobs`, { name: 'resize-image', data: {} })
    for (const _ of [1, 2, 3, 4]) {
      demo.pass(1000)
      expect((await counts(demo, IMAGES)).active).toBe(4)
    }
    await demo.send('PUT', `${IMAGES}/flow-controls`, {
      globalConcurrency: 9,
      globalRateLimit: { max: 5, durationMs: 1000 },
    })
    expect(await metrics()).toMatchObject({
      queue: { isMaxed: false },
      meta: { concurrency: 9, max: 5, duration: 1000 },
    })
    const meta = async () =>
      (await demo.get('/c/demo-redis/redis-keys/value/bull%3Aimage%3Aresize%3Ameta')).body.value
    expect(await meta()).toMatchObject({ concurrency: 9, max: 5, duration: 1000 })
    // A field that is left out stays; null removes the limit.
    await demo.send('PUT', `${IMAGES}/flow-controls`, { globalConcurrency: null })
    expect((await demo.get(`${IMAGES}/flow-controls`)).body).toMatchObject({
      globalConcurrency: null,
      globalRateLimit: { max: 5, durationMs: 1000 },
      isMaxed: false,
    })
    expect(await meta()).not.toHaveProperty('concurrency')
  })

  it('lists jobs in the order and pages of the real API', async () => {
    const demo = setup()
    const [first, second] = await ids(demo, RECEIPTS, 'failed')
    await demo.send('POST', `${RECEIPTS}/jobs/${second}/retry`, {})
    expect((await ids(demo, RECEIPTS, 'waiting'))[0]).toBe(second)
    demo.pass(10_000)
    expect((await ids(demo, RECEIPTS, 'completed'))[0]).toBe(second)
    expect(await ids(demo, RECEIPTS, 'failed')).toContain(first)
    // Without a status, every page holds a slice of each state.
    const page = (await demo.get(`${RECEIPTS}/jobs?pageSize=5`)).body
    expect(new Set(page.jobs.map((job: Row) => job.status))).toEqual(
      new Set(['waiting', 'active', 'completed', 'failed', 'delayed'])
    )
    // A search is answered in one page; an exact id gives that job alone.
    const found = (await demo.get(`${RECEIPTS}/jobs?name=RECEIPT&status=waiting&pageSize=5`)).body
    expect(found).toMatchObject({ total: 64, hasMore: false, nextCursor: null, totalPages: 1 })
    expect(found.jobs).toHaveLength(64)
    const exact = (await demo.get(`${RECEIPTS}/jobs?jobId=job-1042`)).body
    expect(exact.jobs.map((job: Row) => job.id)).toEqual(['job-1042'])
  })

  it('runs a bulk retry at the pace of the workers', async () => {
    const demo = setup()
    const all = await demo.send('POST', `${RECEIPTS}/jobs/retry`, { statuses: ['all'] })
    expect(all.body).toMatchObject({ success: 427, retriedByStatus: { completed: 420, failed: 7 } })
    const pause = async () => {
      await demo.send('POST', `${RECEIPTS}/pause`)
      demo.pass(60_000)
      await demo.send('POST', `${RECEIPTS}/resume`)
    }
    for (const step of [demo.pass, pause, demo.pass]) {
      await step(1500)
      // Six were running already, and three workers take five jobs each.
      expect((await counts(demo, RECEIPTS)).active).toBeLessThanOrEqual(6 + 3 * 5)
    }
    demo.pass(5 * 60_000)
    expect(await counts(demo, RECEIPTS)).toMatchObject({ waiting: 64, active: 6, completed: 427 })
  })

  // Checked against BullMQ: a pause moves the waiting jobs to a list of their
  // own, which the counts keep apart and a list of waiting jobs takes in.
  it('counts the held jobs of a paused queue as paused, and lists them as waiting', async () => {
    const demo = setup()
    const page = (await demo.get('/c/demo-redis/queues')).body
    const listed = page.queues.find((queue: { name: string }) => queue.name === 'billing:invoices')
    expect(listed.jobCounts).toMatchObject({ waiting: 0, paused: 38 })
    expect(await counts(demo, INVOICES)).toEqual(listed.jobCounts)
    // The total at the top of the page leaves them out, like the real one.
    const waiting = page.queues.map((queue: typeof listed) => queue.jobCounts.waiting)
    expect(page.totalJobCounts.waiting).toBe(waiting.reduce((a: number, b: number) => a + b, 0))
    const held = await rows(demo, INVOICES, 'waiting')
    expect(held).toHaveLength(38)
    expect(new Set(held.map((job) => job.status))).toEqual(new Set(['waiting']))
    await demo.send('POST', `${INVOICES}/resume`)
    expect(await counts(demo, INVOICES)).toMatchObject({ waiting: 38, paused: 0 })
  })

  it('stops the chart when a queue is paused, without erasing its past', async () => {
    const demo = setup()
    const points = async () =>
      (await demo.get(`${RECEIPTS}/metrics?windowMinutes=60`)).body.series.points as Array<{
        timestamp: number
        completed: number
      }>
    const before = await points()
    await demo.send('POST', `${RECEIPTS}/pause`)
    demo.pass(10 * 60_000)
    const after = await points()
    const history = (list: typeof before) =>
      list
        .filter(({ timestamp }) => timestamp >= after[0].timestamp)
        .filter(({ timestamp }) => timestamp < before[59].timestamp)
        .map(({ timestamp, completed }) => [timestamp, completed])
    expect(history(after)).toHaveLength(49)
    expect(history(after)).toEqual(history(before))
    expect(after.slice(-9).map((point) => point.completed)).toEqual(Array(9).fill(0))
  })

  it('removes jobs like BullMQ: not while they run, and not a scheduler’s next run', async () => {
    const demo = setup()
    const remove = (jobIds: string[], removeScheduler?: boolean) =>
      demo.send('POST', `${RECEIPTS}/jobs/remove`, { jobIds, removeScheduler })
    const [active] = await ids(demo, RECEIPTS, 'active')
    const mixed = await remove(['job-1042', active])
    expect(mixed.status).toBe(409)
    expect(mixed.body).toMatchObject({ success: 1, failed: 1, errors: [{ jobId: active }] })
    expect(await counts(demo, RECEIPTS)).toMatchObject({ failed: 6, active: 6 })
    const next = (await ids(demo, RECEIPTS, 'delayed')).find((id) => id.startsWith('repeat:'))
    expect((await remove([next as string])).status).toBe(409)
    expect((await remove([next as string], true)).body).toMatchObject({ schedulersRemoved: 1 })
    expect((await demo.get(RECEIPTS)).body.scheduledJobsCount).toBe(0)
    expect((await counts(demo, RECEIPTS)).delayed).toBe(4)
  })

  it('deletes a queue only when the real API would', async () => {
    const demo = setup()
    const remove = (confirmName: string) => demo.send('DELETE', INVOICES, { confirmName })
    expect((await remove('billing')).body.canDelete).toBe(false)
    const full = await remove('billing:invoices')
    expect([full.status, full.body.error]).toEqual([
      400,
      'Cannot delete queue with 38 jobs. Remove all jobs first.',
    ])
    await purge(demo, INVOICES, 'billing:invoices', ['all'])
    expect((await remove('billing:invoices')).body).toEqual({
      success: true,
      deleted: 'billing:invoices',
    })
    const list = (await demo.get('/c/demo-redis/queues')).body
    expect(list).toMatchObject({ total: 5, discovery: { indexed: { total: 5 } } })
    const { keys } = (await demo.get('/c/demo-redis/redis-keys/search?pattern=bull:billing*')).body
    expect(keys).toEqual([])
  })

  it('counts a scheduler’s failures from its jobs, and stops it with its next run', async () => {
    const demo = setup()
    const path = '/c/demo-redis/scheduled-jobs/queue/reports%3Anightly/nightly-report'
    const reports = '/c/demo-redis/queues/reports%3Anightly'
    const scheduler = async () => (await demo.get(path)).body.scheduler
    expect(await scheduler()).toMatchObject({ recentFailedCount: 1 })
    await demo.send('POST', `${reports}/jobs/retry`, { statuses: ['failed'] })
    expect(await scheduler()).toMatchObject({ recentFailedCount: 0 })
    expect((await demo.send('DELETE', path)).body).toEqual({ success: true })
    expect((await demo.get(path)).status).toBe(404)
    expect((await counts(demo, reports)).delayed).toBe(0)
  })

  it('runs a scheduler on time and plans the run after it', async () => {
    const demo = setup()
    const path = '/c/demo-redis/scheduled-jobs/queue/search%3Aindex/refresh-index'
    const before = (await demo.get(path)).body.scheduler
    demo.pass(before.nextRun - START + 10_000)
    const after = (await demo.get(path)).body.scheduler
    expect(after.nextRun).toBe(before.nextRun + before.every)
    expect(after.iterationCount).toBe(before.iterationCount + 1)
  })

  it('adds a job with exactly the options that were set', async () => {
    const demo = setup()
    const add = async (options: object) => {
      const added = await demo.send('POST', `${RECEIPTS}/jobs`, { name: 'x', data: {}, ...options })
      return `${RECEIPTS}/jobs/${added.body.jobId}`
    }
    const plain = await add({ delay: 0, priority: 0, attempts: 1 })
    const urgent = await add({ priority: 5 })
    const gone = await add({ removeOnComplete: true })
    expect((await demo.get(plain)).body).toMatchObject({ opts: { attempts: 0 }, maxAttempts: 0 })
    expect((await demo.get(urgent)).body).toMatchObject({ status: 'prioritized', priority: 5 })
    const { body } = await demo.get(`${RECEIPTS}/metrics?priorities=5,10&includePrometheus=1`)
    expect(body.priorities).toEqual({ sampled: [5, 10], counts: { 5: 1, 10: 0 } })
    expect(body.prometheus.metrics).toContain('state="prioritized"} 1')
    demo.pass(10_000)
    expect((await demo.get(plain)).body.status).toBe('completed')
    expect((await demo.get(gone)).status).toBe(404)
    // A number keeps that many of the completed jobs.
    const last = await add({ removeOnComplete: 2 })
    demo.pass(10_000)
    const kept = await ids(demo, RECEIPTS, 'completed')
    expect(kept).toHaveLength(2)
    expect(last.endsWith(`/${kept[0]}`)).toBe(true)
  })

  it('closes the incidents of a rule that is turned off, narrowed or deleted', async () => {
    const rule = '/c/demo-redis/alerts/rules/demo-rule'
    const changes: Array<[string, unknown, string]> = [
      ['PATCH', { name: 'Renamed' }, 'firing'],
      ['PATCH', { enabled: false }, 'resolved'],
      ['PATCH', { filterQueueNames: ['image:resize'] }, 'resolved'],
      ['DELETE', undefined, 'resolved'],
    ]
    for (const [method, change, status] of changes) {
      const demo = setup()
      expect((await demo.send(method, rule, change)).status).toBeLessThan(300)
      const [event] = (await demo.get('/alerts/events')).body.events
      expect(event.status, JSON.stringify(change)).toBe(status)
    }
  })

  it('suggests alerts for the connection without rules and creates each one once', async () => {
    const demo = setup()
    const path = '/c/demo-staging/alerts'
    expect((await demo.get(`${path}/rules`)).body.rules).toEqual([])
    expect((await demo.get('/c/demo-redis/alerts/suggestions')).body.hasSchedules).toBe(true)
    expect((await demo.get(`${path}/suggestions`)).body).toEqual({
      hasSchedules: false,
      mostWaiting: expect.any(Number),
      mostFailuresLastHour: expect.any(Number),
      mostFailuresTenMinutes: expect.any(Number),
      failuresEstimated: false,
      failuresUnclear: false,
      problem: null,
    })
    const rule = {
      name: 'Workers are gone',
      type: 'workers_missing',
      queueName: null,
      queueFilterMode: 'exclude',
      filterQueueNames: [],
      config: { minWorkers: 1, missingMinutes: 5, onlyWhenWaiting: true },
      notificationChannels: [],
      onlyIfMissing: true,
    }
    const first = await demo.send('POST', `${path}/rules`, rule)
    expect([first.status, first.body.created]).toEqual([201, true])
    const again = await demo.send('POST', `${path}/rules`, rule)
    expect(again.body).toMatchObject({ created: false, rule: { id: first.body.rule.id } })
    expect((await demo.get(`${path}/rules`)).body.rules).toHaveLength(1)
  })

  it('hides the threshold of a snoozed memory rule until it wakes', async () => {
    const demo = setup()
    const thresholds = async () =>
      (await demo.get('/c/demo-redis/metrics/redis-health')).body.thresholds
    expect(await thresholds()).toHaveLength(1)
    const rule = '/c/demo-redis/alerts/rules/demo-memory-rule'
    await demo.send('POST', `${rule}/snooze`, { minutes: 60 })
    expect(await thresholds()).toEqual([])
    demo.pass(2 * HOUR)
    expect(await thresholds()).toHaveLength(1)
  })
})

it('does not know private connections, whatever the server offers', async () => {
  const { get, send } = setup()
  expect((await get('/app/config')).body.connectors).toBeUndefined()
  for (const connection of (await get('/connections')).body.connections)
    expect(connection.kind).toBeUndefined()
  for (const path of ['', '/demo-redis/rotate', '/demo-redis/revoke', '/demo-redis/check']) {
    const { status, body } = await send('POST', `/connectors${path}`, {})
    expect([status, body.error], path).toEqual([403, DEMO_REFUSAL])
  }
})
