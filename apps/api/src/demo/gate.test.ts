import { describe, expect, it } from 'bun:test'
import { MCP_READ_TOOL_NAMES, MCP_WRITE_TOOL_NAMES } from '@durabull/mcp'
import {
  findAllowed,
  judgeAgentRequest,
  keepsTooMany,
  namesOtherQueue,
  runsTooOften,
  skipsMonths,
} from './gate'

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

describe('a schedule whose next date is hard to find', () => {
  const cron = (pattern: string) => ({ schedule: { type: 'cron', pattern } })

  it.each([
    cron('0 0 31 2 *'),
    cron('0 0 0 31 2,4 1'),
    // The fields in front may be left out.
    cron('31 2 *'),
    cron(' 0  0 29\t2 * '),
    cron('0 0 30 */2 *'),
  ])('is refused: %j', (body) => {
    expect(skipsMonths(body)).toBe(true)
  })

  it.each([
    cron('* * * * *'),
    cron('0 30 9 * * 1-5'),
    cron('0 0 31 * *'),
    cron('@monthly'),
    { schedule: { type: 'every', everyMs: 10_000 } },
    { schedule: null },
    null,
  ])('is not the case for %j', (body) => {
    expect(skipsMonths(body)).toBe(false)
  })
})

describe('what a schedule leaves behind', () => {
  it.each([
    { options: { removeOnComplete: false } },
    { options: { removeOnFail: false } },
    { options: { removeOnComplete: 101 } },
    { options: { removeOnComplete: true, removeOnFail: 1_000_000 } },
  ])('refuses %j', (body) => {
    expect(keepsTooMany(body)).toBe(true)
  })

  it.each([
    { options: { removeOnComplete: true, removeOnFail: 100 } },
    { options: {} },
    {},
    null,
  ])('accepts %j, because the workers of the demo keep few', (body) => {
    expect(keepsTooMany(body)).toBe(false)
  })
})

describe('the queues of an alert rule', () => {
  it('have to be those of the shop', () => {
    expect(namesOtherQueue({ queueName: 'order-processing' })).toBe(false)
    expect(namesOtherQueue({ queueName: null, filterQueueNames: ['order-processing'] })).toBe(false)
    expect(namesOtherQueue({ enabled: false })).toBe(false)
    expect(namesOtherQueue(null)).toBe(false)
    expect(namesOtherQueue({ queueName: 'x' })).toBe(true)
    expect(namesOtherQueue({ filterQueueNames: ['order-processing', 'x'] })).toBe(true)
    expect(namesOtherQueue({ filterQueueNames: 'x' })).toBe(true)
  })
})

describe('what an agent may do', () => {
  const call = (name: unknown) => ({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name },
  })

  // A new tool fails here until somebody decides whether it is safe for strangers (gate.ts).
  it.each([...MCP_READ_TOOL_NAMES])('counts %s as a read', (tool) => {
    expect(judgeAgentRequest(call(tool))).toBe('read')
  })
  it.each([...MCP_WRITE_TOOL_NAMES])('counts %s as a change', (tool) => {
    expect(judgeAgentRequest(call(tool))).toBe('change')
  })

  it('refuses everything else', () => {
    for (const body of [
      call('new_tool'),
      call(undefined),
      { method: 'tools/call' },
      { method: 'tools/call', params: null },
      [call('ping')],
      null,
      undefined,
      'x',
    ]) {
      expect(judgeAgentRequest(body)).toBeNull()
    }
    expect(judgeAgentRequest({ method: 'tools/list' })).toBe('read')
  })
})
