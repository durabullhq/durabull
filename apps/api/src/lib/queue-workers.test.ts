import { describe, expect, it } from 'bun:test'
import type { Queue } from 'bullmq'
import { listQueueEventClients, listQueueWorkers } from './queue-workers'

const queueWith = (workers: Record<string, string>[], options?: { db?: number }) =>
  ({
    getWorkers: async () => workers,
    getQueueEvents: async () => workers,
    client: Promise.resolve({ options }),
  }) as unknown as Queue

describe('listQueueWorkers', () => {
  const workers = [
    { id: '1', addr: '10.0.0.1:5000', db: '0' },
    { id: '2', addr: '10.0.0.2:5000', db: '3' },
  ]

  it('counts only the workers in the database of the connection', async () => {
    expect(await listQueueWorkers(queueWith(workers, { db: 3 }))).toEqual([workers[1]!])
    expect(await listQueueWorkers(queueWith(workers, {}))).toEqual([workers[0]!])
    // A cluster client has no such option, and a cluster has only database 0.
    expect(await listQueueWorkers(queueWith(workers))).toEqual([workers[0]!])
    // What ioredis makes of `redis://host/bullmq`. It stays in database 0 then.
    expect(await listQueueWorkers(queueWith(workers, { db: Number.NaN }))).toEqual([workers[0]!])
    expect(await listQueueEventClients(queueWith(workers, { db: 3 }))).toEqual([workers[1]!])
  })

  it('keeps workers of a server that does not name the database', async () => {
    const [worker] = await listQueueWorkers(
      queueWith([{ id: '1', addr: '10.0.0.1:5000' }], { db: 3 })
    )
    expect(worker?.id).toBe('1')
  })

  it('does not show where on the server a socket is', async () => {
    const [worker] = await listQueueWorkers(
      queueWith([{ id: '1', addr: '/tmp/kv.sock:0', laddr: '/tmp/kv.sock:0', db: '0' }], { db: 0 })
    )
    expect(worker).toEqual({ id: '1', addr: 'local socket', laddr: 'local socket', db: '0' })
  })
})
