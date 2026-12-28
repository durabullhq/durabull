import { beforeEach, describe, expect, it, mock } from 'bun:test'
import { Hono } from 'hono'

const TEST_CONNECTION_ID = '11111111-1111-4111-8111-111111111111'

type FakeJob = {
  getState: ReturnType<typeof mock>
  updateData: ReturnType<typeof mock>
  retry: ReturnType<typeof mock>
}

let fakeJob: FakeJob | null
let getJobMock: ReturnType<typeof mock>
let callOrder: string[]

async function createJobsRouteApp() {
  const { default: jobsRoutes } = await import('./jobs')

  return new Hono()
    .use('*', async (c, next) => {
      c.set('connectionId', TEST_CONNECTION_ID)
      c.set('connectionUrl', 'redis://localhost:6379/0')
      c.set('connectionPrefix', 'bull')
      await next()
    })
    .route('/', jobsRoutes)
}

describe('jobs routes', () => {
  beforeEach(() => {
    callOrder = []
    fakeJob = {
      getState: mock(async () => 'failed'),
      updateData: mock(async () => {
        callOrder.push('updateData')
      }),
      retry: mock(async () => {
        callOrder.push('retry')
      }),
    }
    getJobMock = mock(async () => fakeJob)

    mock.module('../lib/connection-options', () => ({
      getConnectionRedisOptions: () => ({}),
    }))
    mock.module('../lib/redis', () => ({
      getQueue: mock(async () => ({
        getJob: getJobMock,
      })),
    }))
  })

  it('lists a page at most, whatever size somebody asks for', async () => {
    const getRanges = mock(async () => [])
    mock.module('../lib/redis', () => ({
      getQueue: mock(async () => ({
        getJobs: getRanges,
        getJobCountByTypes: mock(async () => 500),
      })),
    }))
    const app = await createJobsRouteApp()
    const sizes: number[] = []
    for (const pageSize of ['-1', '0', 'x', '7', '100000']) {
      const res = await app.request(`/emails/jobs?status=failed&pageSize=${pageSize}`)
      sizes.push(((await res.json()) as { pageSize: number }).pageSize)
    }
    expect(sizes).toEqual([1, 20, 20, 7, 100])
    // To Redis, an end of -1 means "up to the last job".
    for (const [, start, end] of getRanges.mock.calls as unknown as [unknown, number, number][]) {
      expect(end).toBeGreaterThanOrEqual(start)
      expect(end - start).toBeLessThan(100)
    }
  })

  it('update-data succeeds on a failed job and calls updateData with the parsed payload', async () => {
    const app = await createJobsRouteApp()
    const payload = { message: 'rewritten', nested: { ok: true } }

    const res = await app.request('/emails/jobs/job-1/data', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: payload }),
    })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true, state: 'failed' })
    expect(fakeJob?.updateData).toHaveBeenCalledTimes(1)
    expect(fakeJob?.updateData.mock.calls[0]?.[0]).toEqual(payload)
  })

  it('update-data returns 404 when the job is missing', async () => {
    fakeJob = null
    const app = await createJobsRouteApp()

    const res = await app.request('/emails/jobs/missing/data', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: { ok: true } }),
    })

    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'Job not found' })
  })

  it('update-data returns 409 and does not call updateData when the job is active', async () => {
    fakeJob = {
      getState: mock(async () => 'active'),
      updateData: mock(async () => {
        callOrder.push('updateData')
      }),
      retry: mock(async () => {
        callOrder.push('retry')
      }),
    }
    const app = await createJobsRouteApp()

    const res = await app.request('/emails/jobs/job-1/data', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: { ok: true } }),
    })

    expect(res.status).toBe(409)
    const body = (await res.json()) as { error: string; state: string }
    expect(body.state).toBe('active')
    expect(typeof body.error).toBe('string')
    expect(body.error).toContain('active')
    expect(fakeJob.updateData).not.toHaveBeenCalled()
  })

  it('update-data rejects a body with no data key', async () => {
    const app = await createJobsRouteApp()

    const res = await app.request('/emails/jobs/job-1/data', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(JSON.stringify(body)).toContain('data is required')
  })

  it('update-data accepts a non-object payload such as an array', async () => {
    const app = await createJobsRouteApp()
    const payload = [1, 'two', { three: true }]

    const res = await app.request('/emails/jobs/job-1/data', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: payload }),
    })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true, state: 'failed' })
    expect(fakeJob?.updateData.mock.calls[0]?.[0]).toEqual(payload)
  })

  it('update-data accepts an explicit null payload', async () => {
    const app = await createJobsRouteApp()

    const res = await app.request('/emails/jobs/job-1/data', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: null }),
    })

    expect(res.status).toBe(200)
    expect(fakeJob?.updateData).toHaveBeenCalledTimes(1)
    expect(fakeJob?.updateData.mock.calls[0]?.[0]).toBeNull()
  })

  it('single-job retry updates data before retrying', async () => {
    const app = await createJobsRouteApp()
    const payload = { rewritten: true }

    const res = await app.request('/emails/jobs/job-1/retry', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: payload }),
    })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true })
    expect(fakeJob?.updateData).toHaveBeenCalledTimes(1)
    expect(fakeJob?.updateData.mock.calls[0]?.[0]).toEqual(payload)
    expect(fakeJob?.retry).toHaveBeenCalledTimes(1)
    expect(callOrder).toEqual(['updateData', 'retry'])
  })

  it('single-job retry preserves an explicit null replacement', async () => {
    const app = await createJobsRouteApp()

    const res = await app.request('/emails/jobs/job-1/retry', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: null }),
    })

    expect(res.status).toBe(200)
    expect(fakeJob?.updateData.mock.calls[0]?.[0]).toBeNull()
    expect(callOrder).toEqual(['updateData', 'retry'])
  })

  it('single-job retry returns 404 when the job is missing', async () => {
    fakeJob = null
    const app = await createJobsRouteApp()

    const res = await app.request('/emails/jobs/missing/retry', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })

    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'Job not found' })
  })

  it('single-job retry does not requeue when the payload rewrite fails', async () => {
    fakeJob = {
      getState: mock(async () => 'failed'),
      updateData: mock(async () => {
        throw new Error('redis write failed')
      }),
      retry: mock(async () => {
        callOrder.push('retry')
      }),
    }
    const app = await createJobsRouteApp()

    const res = await app.request('/emails/jobs/job-1/retry', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: { rewritten: true } }),
    })

    expect(res.status).toBe(500)
    expect(fakeJob.retry).not.toHaveBeenCalled()
    expect(callOrder).toEqual([])
  })

  it('single-job retry rejects a job that is no longer failed', async () => {
    fakeJob = {
      getState: mock(async () => 'completed'),
      updateData: mock(async () => {
        callOrder.push('updateData')
      }),
      retry: mock(async () => {
        callOrder.push('retry')
      }),
    }
    const app = await createJobsRouteApp()

    const res = await app.request('/emails/jobs/job-1/retry', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: { rewritten: true } }),
    })

    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({
      error: 'Only failed jobs can be retried',
      state: 'completed',
    })
    expect(fakeJob?.updateData).not.toHaveBeenCalled()
    expect(fakeJob?.retry).not.toHaveBeenCalled()
  })

  it('single-job retry without data never calls updateData', async () => {
    const app = await createJobsRouteApp()

    const res = await app.request('/emails/jobs/job-1/retry', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true })
    expect(fakeJob?.updateData).not.toHaveBeenCalled()
    expect(fakeJob?.retry).toHaveBeenCalledTimes(1)
    expect(callOrder).toEqual(['retry'])
  })

  it('bulk retry remains data-agnostic', async () => {
    const app = await createJobsRouteApp()

    const res = await app.request('/emails/jobs/retry', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jobIds: ['job-1'] }),
    })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: 1, failed: 0, errors: [] })
    expect(fakeJob?.updateData).not.toHaveBeenCalled()
    expect(fakeJob?.retry).toHaveBeenCalledTimes(1)
    expect(callOrder).toEqual(['retry'])
  })
})
