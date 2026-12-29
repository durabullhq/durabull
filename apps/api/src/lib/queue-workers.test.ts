import { describe, expect, it } from 'bun:test'
import { CONNECTOR_REDIS_URL } from '@durabull/utils/connector-url'
import type { Queue } from 'bullmq'
import { Redis } from 'ioredis'
import { listQueueEventClients, listQueueWorkers } from './queue-workers'

const queueWith = (workers: Record<string, string>[], options?: { db?: number; host?: string }) =>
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

  it('counts them all behind a private connector, which alone knows the database', async () => {
    const client = new Redis(CONNECTOR_REDIS_URL, { lazyConnect: true })
    for (const { options } of [client, client.duplicate()]) {
      expect(await listQueueWorkers(queueWith(workers, options))).toEqual(workers)
    }
  })

  it('counts those in database 0 where the server refuses the one in the address', async () => {
    let asked = 0
    let error = new Error('Connection is closed.')
    const select = async () => {
      asked += 1
      throw error
    }
    const client = Promise.resolve({ options: { db: 3 }, select })
    const queue = { getWorkers: async () => workers, client } as unknown as Queue
    // A lost connection is no refusal.
    expect(await listQueueWorkers(queue)).toEqual([workers[1]!])

    error = new Error('ERR SELECT is not allowed in cluster mode')
    expect(await listQueueWorkers(queue)).toEqual([workers[0]!])
    expect(await listQueueWorkers(queue)).toEqual([workers[0]!])
    expect(asked).toBe(2)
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
