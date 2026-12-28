import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout, spyOn } from 'bun:test'
import { getDb, organization } from '@durabull/dal'
import type { Redis, RedisOptions } from 'ioredis'
import { DemoAccounts, type KvStore } from './accounts'
import { IDLE_LIMIT_MS, VISIT_LIMIT_MS } from './config'
import { DemoKvStore, findKvBinary, type KvUsage } from './kv-store'
import { PressureGauge } from './pressure'
import { hasKvStore, startTestServer, type TestServer } from './test-server'

setDefaultTimeout(30_000)

const GB = 1024 ** 3
const MINUTE_MS = 60_000

/** Lends accounts from a real store, which tests can make say or do something else. */
async function lend(accounts = 2, replace: Partial<KvStore> = {}) {
  let store!: DemoKvStore
  const lender = new DemoAccounts(
    { hostname: 'demo.localhost', accounts, memoryLimitBytes: 64 * GB },
    (events) => {
      store = new DemoKvStore(findKvBinary() ?? '', accounts, events)
      return new Proxy<KvStore>(store, {
        get(target, key) {
          const value = key in replace ? replace[key as keyof KvStore] : Reflect.get(target, key)
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
    }
  )
  await lender.start()
  const open = async (client: string | null = null) => {
    const opened = await lender.open(client)
    if (!opened) throw new Error('No account')
    return opened
  }
  return { lender, open, store }
}

const isGone = async (check: () => boolean) => {
  const deadline = Date.now() + 10_000
  while (!check()) {
    if (Date.now() > deadline) throw new Error('Still there')
    await Bun.sleep(20)
  }
}
const demoRows = async () => {
  const db = await getDb()
  const rows = await db.select({ id: organization.id }).from(organization)
  return rows.filter(({ id }) => id.startsWith('durabull-demo-')).length
}

describe.skipIf(!hasKvStore)('how a visit ends', () => {
  let server: TestServer
  beforeAll(async () => {
    server = await startTestServer({ DURABULL_DEMO_HOST: undefined })
  })
  afterAll(() => server?.stop())

  it('ends when nobody has used it for a while, and after two hours in any case', async () => {
    const { lender, open } = await lend()
    const [idle, busy] = [await open(), await open()]
    const start = Date.now()

    await lender.check(start + IDLE_LIMIT_MS - MINUTE_MS)
    expect(lender.active).toBe(2)
    busy.visit.lastUsedAt = start + IDLE_LIMIT_MS
    await lender.check(start + IDLE_LIMIT_MS + MINUTE_MS)
    expect(lender.findByToken(idle.token)).toBeNull()
    expect(lender.findByToken(busy.token)).not.toBeNull()

    busy.visit.lastUsedAt = start + VISIT_LIMIT_MS
    await lender.check(start + VISIT_LIMIT_MS + 1_000)
    expect(lender.findByToken(busy.token)).toBeNull()
    await isGone(() => lender.active === 0)
    expect(await demoRows()).toBe(0)
    await lender.stop()
  })

  it('ends for whoever fills the store, and for nobody else', async () => {
    const usage: KvUsage = { residentBytes: 0, filled: 0, keys: new Map() }
    const { lender, open } = await lend(2, { usage: async () => usage })
    const [first, second] = [await open(), await open()]
    usage.keys = new Map([
      [1, 4_001],
      [2, 4_000],
    ])
    await lender.check()
    expect(lender.findByToken(first.token)).toBeNull()
    expect(lender.findByToken(second.token)).not.toBeNull()
    await lender.stop()
  })

  it('ends for whoever stored the most before the store is full for everybody', async () => {
    const { lender, open, store } = await lend(3)
    const [first, second, third] = [await open(), await open(), await open()]
    first.visit.changedBytes = 100
    second.visit.changedBytes = 2_000_000
    const { admin } = store as unknown as { admin: Redis }
    const database = 2
    for (let index = 0; index < 50; index += 1) {
      const key = `filler-${index}`
      await admin.multi().select(database).set(key, 'x'.repeat(1_000_000)).select(0).exec()
    }
    expect((await store.usage()).filled).toBeGreaterThan(0.8)

    await lender.check()
    await isGone(() => lender.active === 2)
    expect(lender.findByToken(second.token)).toBeNull()
    expect((await store.usage()).filled).toBeLessThan(0.3)
    await lender.check()
    expect(lender.findByToken(first.token)).not.toBeNull()
    expect(lender.findByToken(third.token)).not.toBeNull()
    await lender.stop()
  })

  it('counts the keys of every account', async () => {
    const { lender, open, store } = await lend(2)
    await open()
    const { keys, residentBytes } = await store.usage()
    expect(keys.get(1)).toBeGreaterThan(100)
    expect(keys.get(1)).toBeLessThan(2_000)
    expect(keys.get(2)).toBe(0)
    expect(residentBytes).toBeGreaterThan(1024 * 1024)
    await lender.stop()
  })

  it('ends for all of them before the server runs out of memory', async () => {
    let residentBytes = 0
    const { lender, open } = await lend(2, {
      usage: async () => ({ residentBytes, filled: 0, keys: new Map() }),
    })
    await open()
    // Too much for somebody new, and not yet for those who are there.
    residentBytes = 50 * GB
    await lender.check()
    expect(lender.active).toBe(1)
    expect(await lender.open(null)).toBeNull()
    residentBytes = 60 * GB
    await lender.check()
    expect(lender.active).toBe(0)
    await lender.stop()
  })

  it('watches the memory also while the store does not answer', async () => {
    let fails = false
    const { lender, open } = await lend(2, {
      usage: async () => {
        if (fails) throw new Error('No answer')
        return { residentBytes: 60 * GB, filled: 0, keys: new Map() }
      },
    })
    const errors = spyOn(console, 'error').mockImplementation(() => {})
    await open()
    fails = true
    await lender.check()
    expect(lender.active).toBe(1)
    fails = false
    await lender.check()
    expect(lender.active).toBe(0)
    errors.mockRestore()
    await lender.stop()
  })

  it('lets a visit cause 300 incidents, and none once it is over', async () => {
    const { lender, open } = await lend()
    const [loud, quiet] = [(await open()).visit, (await open()).visit]
    for (let index = 0; index < 300; index += 1) {
      expect(lender.mayAddIncident(loud.connectionId)).toBe(true)
      lender.countIncident(loud.connectionId)
    }
    expect(lender.mayAddIncident(loud.connectionId)).toBe(false)
    expect(lender.mayAddIncident(quiet.connectionId)).toBe(true)
    await lender.stop()
    expect(lender.mayAddIncident(quiet.connectionId)).toBe(false)
  })

  it('gives three accounts at most to one address', async () => {
    const { lender, open } = await lend(5)
    for (let index = 0; index < 3; index += 1) await open('203.0.113.7')
    expect(await lender.open('203.0.113.7')).toBeNull()
    await open('203.0.113.8')
    await lender.stop()
  })
})

describe.skipIf(!hasKvStore)('when the store fails', () => {
  let server: TestServer
  let errors: ReturnType<typeof spyOn>
  beforeAll(async () => {
    server = await startTestServer({ DURABULL_DEMO_HOST: undefined })
    errors = spyOn(console, 'error').mockImplementation(() => {})
  })
  afterAll(async () => {
    errors?.mockRestore()
    await server?.stop()
  })

  it('checks visits also if it comes up only later', async () => {
    const intervals = spyOn(globalThis, 'setInterval')
    const lender = new DemoAccounts(
      { hostname: 'demo.localhost', accounts: 1, memoryLimitBytes: null },
      () => ({
        isReady: true,
        start: () => Promise.reject(new Error('Too slow')),
        stop: async () => {},
        open: () => Promise.reject(new Error('Not here')),
        close: async () => {},
        usage: () => Promise.reject(new Error('Not here')),
      })
    )
    await expect(lender.start()).rejects.toThrow('Too slow')
    expect(intervals.mock.calls.map(([, ms]) => ms)).toEqual(
      expect.arrayContaining([15_000, 10 * MINUTE_MS])
    )
    expect(PressureGauge.prototype.start).toHaveBeenCalled()
    intervals.mockRestore()
    await lender.stop()
  })

  it('ends every visit when it dies, and lends again once it is back', async () => {
    const { lender, open, store } = await lend()
    const { token } = await open()
    killStore(store)
    await isGone(() => lender.active === 0)
    expect(lender.findByToken(token)).toBeNull()
    expect(await demoRows()).toBe(0)
    await isGone(() => store.isReady)
    await open()
    await lender.stop()
    expect(await demoRows()).toBe(0)
  })

  it('does not wait for a store that dies while an account is prepared', async () => {
    // At different moments: before, during and after the workers of the account connect.
    for (const delay of [0, 5, 20, 60, 120]) {
      const { lender, store } = await lend()
      const opening = lender.open(null)
      await Bun.sleep(delay)
      killStore(store)
      const startedAt = Date.now()
      await opening
      await lender.stop()
      expect(Date.now() - startedAt, `after ${delay} ms`).toBeLessThan(4_000)
      expect(lender.active).toBe(0)
      expect(await demoRows()).toBe(0)
    }
  })

  it('gives up on connections of an account that is over', async () => {
    const { lender, store } = await lend()
    const options: RedisOptions = await store.open(1, 'somebody', 'shop-x')
    const retry = (options.retryStrategy ?? (() => null)) as (attempts: number) => number | null
    expect(retry(1)).toBeGreaterThan(0)
    await store.close(1, 'somebody')
    expect(retry(1)).toBeNull()
    await lender.stop()
  })
})

function killStore(store: DemoKvStore): void {
  const { child } = store as unknown as { child: { kill(signal: string): void } | null }
  child?.kill('SIGKILL')
}
