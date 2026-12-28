import { afterEach, beforeEach, describe, expect, it, setSystemTime, spyOn } from 'bun:test'
import { OutageLog } from './outage-log'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const START = new Date('2026-10-28T00:00:00Z').getTime()

describe('OutageLog', () => {
  const lines: string[] = []
  let spies: Array<{ mockRestore(): void }> = []
  let log: OutageLog

  const at = (ms: number) => setSystemTime(new Date(START + ms))
  const take = () => lines.splice(0)

  beforeEach(() => {
    lines.length = 0
    const write = (line: string) => void lines.push(line)
    spies = [
      spyOn(console, 'error').mockImplementation(write),
      spyOn(console, 'log').mockImplementation(write),
    ]
    log = new OutageLog('Redis')
    at(0)
  })

  afterEach(() => {
    for (const spy of spies) spy.mockRestore()
    setSystemTime()
  })

  it('reports an outage once, then once a day, however often it is tried', () => {
    for (let minute = 0; minute < 3 * 24 * 60; minute++) {
      at(minute * MINUTE)
      log.failed('a', 'Orders, a', 'connect ETIMEDOUT')
      log.prune()
    }

    expect(take()).toEqual([
      '❌ Redis unavailable (Orders, a): connect ETIMEDOUT',
      '❌ Redis still unavailable (Orders, a) since 2026-10-28T00:00:00.000Z: connect ETIMEDOUT',
      '❌ Redis still unavailable (Orders, a) since 2026-10-28T00:00:00.000Z: connect ETIMEDOUT',
    ])
  })

  it('reports another cause, but not causes that take turns or differ in a number', () => {
    for (let minute = 0; minute < 60; minute++) {
      at(minute * MINUTE)
      log.failed(
        'a',
        'a',
        minute % 2 ? 'connect ETIMEDOUT' : `connect ECONNREFUSED 192.0.2.${minute}:6379`
      )
    }

    expect(take()).toEqual([
      '❌ Redis unavailable (a): connect ECONNREFUSED 192.0.2.0:6379',
      '❌ Redis unavailable (a): connect ETIMEDOUT',
    ])
  })

  it('stops at a handful of lines when no two errors are the same', () => {
    for (let index = 0; index < 100; index++) log.failed('a', 'a', `ERR ${'x'.repeat(index)}`)
    expect(take()).toHaveLength(5)
  })

  it('reports a new cause right after an outage that had many', () => {
    for (let index = 0; index < 5; index++) log.failed('a', 'a', `ERR ${'x'.repeat(index)}`)
    at(5 * MINUTE)
    log.recovered('a', 'a')
    take()

    for (let minute = 6; minute < 60; minute++) {
      at(minute * MINUTE)
      log.failed('a', 'a', 'connect ETIMEDOUT')
    }
    at(66 * MINUTE)
    log.recovered('a', 'a')
    expect(take()).toEqual([
      '❌ Redis unavailable (a): connect ETIMEDOUT',
      '✅ Redis available again (a) after 60 min',
    ])
  })

  it('reports the recovery and then the next outage', () => {
    log.failed('a', 'a', 'connect ETIMEDOUT')
    expect(log.isDown('a')).toBe(true)
    at(3 * HOUR)
    log.recovered('a', 'a')
    log.recovered('a', 'a')
    expect(log.isDown('a')).toBe(false)
    at(4 * HOUR)
    log.failed('a', 'a', 'connect ETIMEDOUT')

    expect(take()).toEqual([
      '❌ Redis unavailable (a): connect ETIMEDOUT',
      '✅ Redis available again (a) after 3 h',
      '❌ Redis unavailable (a): connect ETIMEDOUT',
    ])
  })

  it('stays quiet about short interruptions that repeat, but not when the last one lasts', () => {
    for (let minute = 0; minute < 9; minute++) {
      at(minute * MINUTE)
      log.failed('a', 'a', 'read ECONNRESET')
      at(minute * MINUTE + 1_000)
      log.recovered('a', 'a')
      log.prune()
    }
    expect(take()).toEqual(['❌ Redis unavailable (a): read ECONNRESET'])

    for (let minute = 9; minute < 30; minute++) {
      at(minute * MINUTE)
      log.failed('a', 'a', 'read ECONNRESET')
    }
    expect(take()).toEqual(['❌ Redis unavailable (a): read ECONNRESET'])
  })

  it('keeps connections apart and starts over for one that was changed', () => {
    log.failed('a', 'a', 'connect ETIMEDOUT')
    log.failed('b', 'b', 'connect ETIMEDOUT')
    log.forget('a')
    log.failed('a', 'a', 'connect ETIMEDOUT')
    log.failed('b', 'b', 'connect ETIMEDOUT')

    expect(take()).toEqual([
      '❌ Redis unavailable (a): connect ETIMEDOUT',
      '❌ Redis unavailable (b): connect ETIMEDOUT',
      '❌ Redis unavailable (a): connect ETIMEDOUT',
    ])
  })

  it('forgets what nobody has tried to reach for a day', () => {
    log.failed('a', 'a', 'connect ETIMEDOUT')
    at(24 * HOUR)
    log.prune()
    expect(log.isDown('a')).toBe(false)
  })
})
