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
    expect(connections[0].open).toBe(0)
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
