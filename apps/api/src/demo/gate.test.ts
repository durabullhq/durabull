import { describe, expect, it } from 'bun:test'
import { findAllowed, runsTooOften } from './gate'

const C = '/api/c/1d0f'

describe('what a visitor of the demo may do', () => {
  it('names the connection of the path, so that it can be compared', () => {
    expect(findAllowed('GET', `${C}/queues`)).toEqual({ connection: '1d0f' })
    expect(findAllowed('HEAD', `${C}/queues`)).toEqual({ connection: '1d0f' })
    expect(findAllowed('GET', '/api/connections')).toEqual({ connection: undefined })
  })

  it.each([
    ['POST', `${C}/queues/mail/pause`],
    ['POST', `${C}/queues/mail/jobs`],
    ['POST', `${C}/queues/mail/jobs/retry`],
    ['POST', `${C}/queues/mail/jobs/7/retry`],
    ['PUT', `${C}/scheduled-jobs/queue/mail/nightly`],
    ['PATCH', `${C}/alerts/rules/9`],
    ['DELETE', `${C}/redis-keys/shop%3Amail`],
  ])('allows %s %s', (method, path) => {
    expect(findAllowed(method, path)).not.toBeNull()
  })

  it.each([
    ['PUT', `${C}/queues/mail/pause`],
    ['POST', `${C}/queues/mail/pause/x`],
    ['POST', `${C}/queues/mail/new-action`],
    ['POST', `${C}/queues/mail/jobs/7/new-action`],
    ['GET', `${C}/queues/mail/new-view`],
    ['GET', `x${C}/queues`],
    ['GET', `${C}/queues\n`],
    ['GET', `${C}/queues/`],
    ['GET', `${C}//queues`],
    ['POST', '/api/connections'],
    ['PATCH', '/api/connections/1d0f'],
    ['OPTIONS', '/api/connections'],
    ['TRACE', '/api/connections'],
    ['constructor', '/api/connections'],
  ])('refuses %s %j', (method, path) => {
    expect(findAllowed(method, path)).toBeNull()
  })
})

describe('schedules of a visitor', () => {
  const cron = (pattern: string) => ({ schedule: { type: 'cron', pattern } })
  const every = (everyMs: unknown) => ({ schedule: { type: 'every', everyMs } })

  it.each([
    every(1_000),
    every(9_999),
    cron('* * * * * *'),
    cron('*/2 * * * * *'),
    cron('0,30 * * * * *'),
    cron('  0-59  * * * * *'),
    cron('@secondly'),
    cron('@SECONDLY'),
  ])('refuses %j, because it runs many times a minute', (body) => {
    expect(runsTooOften(body)).toBe(true)
  })

  it.each([
    every(10_000),
    cron('* * * * *'),
    cron('0 * * * * *'),
    cron('@daily'),
    {},
    null,
    'x',
  ])('accepts %j', (body) => {
    expect(runsTooOften(body)).toBe(false)
  })
})
