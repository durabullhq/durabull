import { afterEach, expect, spyOn, test } from 'bun:test'
import { type BackgroundLeaseStore, keepBackgroundLease } from './background-lease'

/** The lease row as the database keeps it, with its own clock and a switch for outages. */
class FakeStore implements BackgroundLeaseStore {
  holder = ''
  epoch = 0
  expiresAt = 0
  reachable = true
  hanging = false
  calls = 0

  private async answer<T>(value: () => T): Promise<T> {
    this.calls += 1
    if (this.hanging) return new Promise(() => {})
    if (!this.reachable) throw new Error('database is restarting')
    return value()
  }
  acquire(holder: string, ttlMs: number) {
    return this.answer(() => {
      if (this.expiresAt > Date.now() && this.holder !== holder) return null
      this.holder = holder
      this.expiresAt = Date.now() + ttlMs
      return ++this.epoch
    })
  }
  renew(holder: string, epoch: number, ttlMs: number) {
    return this.answer(() => {
      const owned = this.holder === holder && this.epoch === epoch && this.expiresAt > Date.now()
      if (owned) this.expiresAt = Date.now() + ttlMs
      return owned
    })
  }
  async release(holder: string, epoch: number) {
    if (this.holder === holder && this.epoch === epoch) this.expiresAt = 0
  }
}

const TIMES = { ttlMs: 200, renewEveryMs: 50, retryMs: 10, marginMs: 50 }

interface Process {
  state: { running: boolean; starts: number; stops: number }
  lease: ReturnType<typeof keepBackgroundLease>
}
const processes: Process[] = []

function launch(store: BackgroundLeaseStore, start: () => Promise<void> = async () => {}): Process {
  const state = { running: false, starts: 0, stops: 0 }
  const lease = keepBackgroundLease({
    store,
    ...TIMES,
    start: async () => {
      await start()
      state.running = true
      state.starts += 1
    },
    stop: () => {
      state.running = false
      state.stops += 1
    },
    log: () => {},
    warn: () => {},
  })
  const process = { state, lease }
  processes.push(process)
  return process
}

async function until(condition: () => boolean, what: string) {
  const deadline = performance.now() + 2_000
  while (!condition()) {
    if (performance.now() > deadline) throw new Error(`Never happened: ${what}`)
    await Bun.sleep(2)
  }
}

afterEach(() => {
  for (const process of processes.splice(0)) process.lease.abandon()
})

test('a slow release waits however long the old one keeps running, then takes over', async () => {
  const store = new FakeStore()
  const old = launch(store)
  await until(() => old.state.running, 'old release runs the jobs')
  const next = launch(store)

  // Several lease lifetimes: no fixed delay would have been long enough.
  await Bun.sleep(TIMES.ttlMs * 3)
  expect([old.state.running, next.state.running]).toEqual([true, false])
  expect(next.lease.isCurrent()).toBe(false)

  await old.lease.release()
  expect(old.state.running).toBe(false)
  await until(() => next.state.running, 'new release runs the jobs')
  expect(next.lease.fence().epoch).toBeGreaterThan(1)
})

test('a release that fails never disturbs the old one', async () => {
  const store = new FakeStore()
  const old = launch(store)
  await until(() => old.state.running, 'old release runs the jobs')
  const failed = launch(store)
  await Bun.sleep(TIMES.ttlMs)
  await failed.lease.release()
  await Bun.sleep(TIMES.ttlMs * 2)
  expect(failed.state.starts).toBe(0)
  expect(old.state).toEqual({ running: true, starts: 1, stops: 0 })
})

test('every one of several deploys in a row hands over exactly once', async () => {
  const store = new FakeStore()
  let current = launch(store)
  await until(() => current.state.running, 'first release runs')
  for (let deploy = 0; deploy < 5; deploy += 1) {
    const next = launch(store)
    await Bun.sleep(30)
    expect(next.state.running).toBe(false)
    await current.lease.release()
    await until(() => next.state.running, `deploy ${deploy} runs`)
    expect(processes.filter((process) => process.state.running)).toHaveLength(1)
    current = next
  }
})

test('after a crash the successor starts once the lease has run out, not before', async () => {
  const store = new FakeStore()
  const crashed = launch(store)
  await until(() => crashed.state.running, 'owner runs')
  crashed.lease.abandon()
  const expiresAt = store.expiresAt
  const next = launch(store)
  await until(() => next.state.running, 'successor runs')
  expect(Date.now()).toBeGreaterThanOrEqual(expiresAt)
})

test('an owner that wakes from a pause stops before it does anything, by either clock', async () => {
  for (const clock of ['monotonic', 'wall'] as const) {
    const store = new FakeStore()
    const paused = launch(store)
    await until(() => paused.state.running, 'owner runs')
    const now = clock === 'monotonic' ? performance.now() : Date.now()
    const spy =
      clock === 'monotonic'
        ? spyOn(performance, 'now').mockReturnValue(now + TIMES.ttlMs)
        : spyOn(Date, 'now').mockReturnValue(now + TIMES.ttlMs)
    // No timer has fired yet, exactly as in the first moment after waking up.
    expect(paused.lease.isCurrent()).toBe(false)
    spy.mockRestore()
    paused.lease.abandon()
  }
})

test('losing the lease to a successor stops the jobs, and winning it back restarts them', async () => {
  const store = new FakeStore()
  const owner = launch(store)
  await until(() => owner.state.running, 'owner runs')
  store.holder = 'successor'
  store.epoch += 1
  store.expiresAt = Date.now() + 100
  await until(() => !owner.state.running, 'stale owner stops')
  await until(() => owner.state.starts === 2, 'owner is back')
  expect(owner.lease.fence().epoch).toBe(store.epoch)
})

test('a short database outage changes nothing, a long or hanging one stops the jobs', async () => {
  const store = new FakeStore()
  const owner = launch(store)
  await until(() => owner.state.running, 'owner runs')
  store.reachable = false
  await Bun.sleep(80)
  store.reachable = true
  await Bun.sleep(TIMES.ttlMs)
  expect(owner.state).toEqual({ running: true, starts: 1, stops: 0 })

  store.hanging = true
  await until(() => !owner.state.running, 'jobs stop without an answer')
  expect(Date.now()).toBeLessThan(store.expiresAt)
  store.hanging = false
  await until(() => owner.state.running, 'jobs resume')
})

test('a failing start is repeated, and one that finishes too late is undone', async () => {
  const store = new FakeStore()
  let failures = 2
  const flaky = launch(store, async () => {
    if (failures-- > 0) throw new Error('not yet')
  })
  await until(() => flaky.state.running, 'third attempt works')
  await flaky.lease.release()

  let finish = () => {}
  const slow = launch(
    store,
    () =>
      new Promise((resolve) => {
        finish = resolve
      })
  )
  await until(() => slow.lease.isCurrent(), 'slow process owns the lease')
  await slow.lease.release()
  finish()
  await Bun.sleep(5)
  expect(slow.state.running).toBe(false)
})
