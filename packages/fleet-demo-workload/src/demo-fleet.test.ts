import { describe, expect, it } from 'bun:test'
import type { Redis } from 'ioredis'
import { DEMO_OUTAGE, DEMO_QUEUE_NAMES, seedDemoStore } from './demo-fleet'
import { createSimulatedProcessingError } from './errors'
import { shortId } from './random'

/** Stands in for a pipeline and remembers what was written. */
async function recordSeeding(prefix: string) {
  const commands: { name: string; args: unknown[] }[] = []
  const pipeline: unknown = new Proxy(
    {},
    {
      get(_target, name: string) {
        if (name === 'exec') return async () => []
        return (...args: unknown[]) => {
          commands.push({ name, args })
          return pipeline
        }
      },
    }
  )
  const history = await seedDemoStore(
    { pipeline: () => pipeline } as unknown as Redis,
    prefix,
    Date.parse('2026-12-01T12:00:00Z')
  )
  return { commands, history }
}

describe('seedDemoStore', () => {
  it('writes only below the prefix, which is all the store lets a demo account touch', async () => {
    const { commands } = await recordSeeding('shop-1')
    expect(commands.length).toBeGreaterThan(100)
    expect(commands.filter(({ args }) => !String(args[0]).startsWith('shop-1:'))).toEqual([])
  })

  it('describes the jobs it wrote, so that the charts agree with the lists', async () => {
    const { commands, history } = await recordSeeding('shop-1')
    expect(history.map(({ name }) => name)).toEqual([...DEMO_QUEUE_NAMES])
    for (const queue of history) {
      const written = commands.filter(
        ({ name, args }) => name === 'zadd' && args[0] === `shop-1:${queue.name}:failed`
      )
      expect(written).toHaveLength(queue.keptFailures)
    }
    const outage = history.find(({ name }) => name === DEMO_OUTAGE.queueName)
    const failures = outage?.failed.slice(0, DEMO_OUTAGE.startedMinutesAgo) ?? []
    expect(Math.min(...failures)).toBeGreaterThanOrEqual(2)
  })

  it('gives every job an id of its own', async () => {
    const { commands } = await recordSeeding('shop-1')
    const ids = commands.filter(({ name }) => name === 'zadd').map(({ args }) => args[2])
    expect(new Set(ids).size).toBe(ids.length)
  })
})

describe('shortId', () => {
  it('differs for ids of the same moment, or BullMQ takes a new job for one it knows', () => {
    const ids = Array.from({ length: 1_000 }, shortId)
    expect(new Set(ids).size).toBeGreaterThan(995)
  })
})

describe('createSimulatedProcessingError', () => {
  it('shows a stack trace of the shop, not of the server it runs on', () => {
    const { stack } = createSimulatedProcessingError({
      queueName: 'payment-processing',
      jobName: 'settle-payment',
      traceId: 'abc',
      connectionSlug: 'prod-east',
      attempt: 1,
    })
    const files = [...(stack ?? '').matchAll(/\((.+?):\d+:\d+\)/g)].map((match) => match[1] ?? '')
    expect(files.length).toBeGreaterThan(2)
    expect(files.filter((file) => !/^(\/srv\/commerce\/|node:)/.test(file))).toEqual([])
  })
})
