import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  setDefaultTimeout,
  setSystemTime,
  spyOn,
} from 'bun:test'
import http from 'node:http'
import https from 'node:https'
import { alertDelivery, demoAccountRepository, eq, getDb, organization } from '@durabull/dal'
import * as email from '@durabull/email'
import { demoRedisUrl } from '@durabull/utils/demo-account'
import { Redis } from 'ioredis'
import { __alertMonitorTestUtils } from '../lib/alert-monitor'
import { ALLOWED } from './gate'
import { PressureGauge } from './pressure'
import { demoRedisOptions } from './registry'
import { APP, DEMO, hasKvStore, send, startTestServer, type TestServer, visit } from './test-server'

setDefaultTimeout(30_000)

type Visitor = Awaited<ReturnType<typeof visit>>
const { runPollCycle, processDueAlertDeliveries } = __alertMonitorTestUtils

async function until<T>(read: () => Promise<T | false | undefined>, ms = 10_000): Promise<T> {
  const deadline = Date.now() + ms
  for (;;) {
    const value = await read()
    if (value) return value
    if (Date.now() > deadline) throw new Error('Timed out')
    await Bun.sleep(100)
  }
}

/** What the gate allows, with one entry for each alternative such as `(?:pause|resume)`. */
function everyAllowedPath(): Set<string> {
  const expand = (path: string): string[] => {
    const choice = /\(\?:([^)]+)\)/.exec(path)
    if (!choice?.[1]) return [path]
    return choice[1].split('|').flatMap((option) => expand(path.replace(choice[0], option)))
  }
  return new Set(
    Object.entries(ALLOWED).flatMap(([method, paths]) =>
      paths.flatMap(expand).map((path) => `${method} ${path}`)
    )
  )
}

describe.skipIf(!hasKvStore)('a visit to the demo', () => {
  let server: TestServer
  let ann: Visitor
  let base: string

  beforeAll(async () => {
    server = await startTestServer()
    ann = await visit(server)
    base = `/api/c/${ann.connectionId}`
  })
  afterAll(() => server?.stop())

  it('begins with a shop that has a past and a problem', async () => {
    const { queues } = (await ann.call('GET', `${base}/queues`)).body
    expect(queues).toHaveLength(9)
    const payments = queues.find(({ name }: { name: string }) => name === 'payment-processing')
    expect(payments.jobCounts.failed).toBeGreaterThan(5)

    const { events } = (await ann.call('GET', '/api/alerts/events')).body
    expect(events.map(({ status }: { status: string }) => status).sort()).toEqual([
      'firing',
      'resolved',
    ])
    expect(events[0].summary).toMatch(/^\d+ jobs failed in payment-processing/)

    const history = (await ann.call('GET', `${base}/metrics/queue-history`)).body
    expect(history.range.sampledBuckets).toBeGreaterThan(100)
    expect((await ann.call('GET', '/api/activity')).body.entries.length).toBeGreaterThan(3)
    expect((await ann.call('GET', `${base}/metrics/redis-health`)).body.latest).toBeTruthy()
  })

  it('has live jobs and workers', async () => {
    const { workers } = (await ann.call('GET', `${base}/workers`)).body
    expect(workers.length).toBeGreaterThanOrEqual(9)
    const processed = async () => {
      const { queues } = (await ann.call('GET', `${base}/queues`)).body
      return JSON.stringify(queues.map((queue: { jobCounts: object }) => queue.jobCounts))
    }
    const before = await processed()
    await until(async () => (await processed()) !== before)
  })

  it('does not offer what the gate refuses', async () => {
    for (const path of [
      '/api/connections',
      '/api/alerts/destinations',
      '/api/alerts/integrations/linear',
      '/api/integrations/slack',
    ]) {
      expect((await ann.call('GET', path)).body.canManage, path).toBe(false)
    }
  })

  describe('with everything the gate allows', () => {
    type Step = [method: string, path: string, body?: unknown]
    const untried = everyAllowedPath()

    /** Every step has to work, and no answer may show how the store is reached. */
    const walk = async (visitor: Visitor, steps: Step[]) => {
      const lease = visitor.organization.id.replace('durabull-demo-org-', '')
      const { path: socket, password } = demoRedisOptions(demoRedisUrl(lease))
      const problems: string[] = []
      for (const [method, path, body] of steps) {
        const answer = await visitor.call(method, path, body)
        const text = JSON.stringify(answer.body)
        if (answer.status >= 300) problems.push(`${method} ${path}: ${answer.status} ${text}`)
        for (const secret of [socket, password, '.sock', 'durabull-demo.invalid']) {
          if (text.includes(String(secret))) problems.push(`${method} ${path} shows ${secret}`)
        }
        const [pathname = ''] = path.split('?')
        for (const entry of untried) {
          const [allowedMethod, pattern] = entry.split(' ')
          if (allowedMethod === method && new RegExp(`^${pattern}$`).test(pathname)) {
            untried.delete(entry)
          }
        }
      }
      expect(problems).toEqual([])
    }

    it('shows and changes queues, jobs, schedules and keys', async () => {
      const ben = await visit(server)
      const base = `/api/c/${ben.connectionId}`
      const queue = `${base}/queues/order-processing`
      const payments = `${base}/queues/payment-processing`
      const schedule = `${base}/scheduled-jobs/queue/order-processing`
      const failed = (await ben.call('GET', `${payments}/jobs?status=failed`)).body.jobs
      const [group] = (await ben.call('GET', `${payments}/failed-groups`)).body.groups
      const job = `${payments}/jobs/${failed[0].id}`
      const note = `${ben.organization.slug.replace('demo-', 'shop-')}:note`
      const store = new Redis(
        demoRedisOptions(demoRedisUrl(ben.organization.id.replace('durabull-demo-org-', '')))
      )
      await store.set(note, 'made up')
      const nightly = {
        name: 'tidy-up',
        data: {},
        schedule: { type: 'cron', pattern: '0 3 * * *' },
      }

      await walk(ben, [
        ['GET', '/api/health'],
        ['GET', '/api/app/version'],
        ['GET', '/api/app/config'],
        ['GET', '/api/mode'],
        ['GET', '/api/session'],
        ['GET', '/api/connections'],
        ['GET', `/api/connections/${ben.connectionId}`],
        ['GET', '/api/team/members'],
        ['GET', '/api/activity'],
        ['GET', '/api/activity/export'],
        ['GET', '/api/alerts/summary'],
        ['GET', '/api/alerts/events'],
        ['GET', '/api/alerts/destinations'],
        ['GET', '/api/alerts/webhook-destinations'],
        ['GET', '/api/alerts/integrations/linear'],
        ['GET', '/api/integrations/slack'],
        ['GET', `${base}/queues`],
        ['GET', `${base}/queues/discovery`],
        ['POST', `${base}/queues/discovery`],
        ['GET', queue],
        ['GET', `${queue}/metrics`],
        ['GET', `${queue}/history`],
        ['GET', `${queue}/flow-controls`],
        ['GET', `${queue}/can-delete`],
        ['GET', `${payments}/failed-groups`],
        ['GET', `${queue}/jobs?status=completed`],
        ['GET', job],
        ['GET', `${job}/dependencies`],
        ['GET', `${job}/stacktraces`],
        ['GET', `${job}/logs`],
        ['POST', `${job}/data`, { data: { amount: 1 } }],
        ['POST', `${job}/logs/clear`, { keepMostRecent: 1 }],
        ['POST', `${job}/stacktraces/clear`, { keepMostRecent: 0 }],
        ['DELETE', `${job}/logs`],
        ['POST', `${job}/retry`],
        ['POST', `${payments}/jobs/retry`, { jobIds: [failed[1].id] }],
        ['POST', `${payments}/jobs/remove`, { jobIds: [failed[2].id] }],
        [
          'POST',
          `${payments}/failed-groups/retry`,
          {
            failures: group.failures.slice(0, 2),
            oldest: group.firstSeen,
            newest: group.lastSeen,
          },
        ],
        ['POST', `${queue}/jobs`, { name: 'place-order', data: { id: 1 } }],
        ['POST', `${queue}/pause`],
        ['POST', `${queue}/jobs`, { name: 'place-order', data: { id: 2 }, delay: 60_000 }],
        ['POST', `${queue}/jobs/invoke`, { jobIds: ['none'], jobData: { id: 3 } }],
        ['PUT', `${queue}/flow-controls`, { globalConcurrency: 3 }],
        ['POST', `${queue}/flow-controls/clear-rate-limit`],
        ['POST', `${queue}/resume`],
        ['POST', `${queue}/clean`, { status: 'completed' }],
        ['POST', `${queue}/purge`, { confirmName: 'order-processing', statuses: ['completed'] }],
        ['POST', schedule, { ...nightly, schedulerId: 'nightly' }],
        ['GET', schedule],
        ['GET', `${schedule}/nightly`],
        ['PUT', `${schedule}/nightly`, nightly],
        ['DELETE', `${schedule}/nightly`],
        ['GET', `${base}/scheduled-jobs`],
        ['GET', `${base}/metrics`],
        ['GET', `${base}/metrics/redis-health`],
        ['GET', `${base}/metrics/queue-history`],
        ['GET', `${base}/workers`],
        ['GET', `${base}/redis-keys/search?pattern=*`],
        ['GET', `${base}/redis-keys/value/${encodeURIComponent(note)}`],
        ['DELETE', `${base}/redis-keys/${encodeURIComponent(note)}`],
        ['POST', `${base}/queues/return-processing/pause`],
        ['POST', `${base}/queues/return-processing/obliterate`],
      ])

      // It is gone now, and only an empty queue can be deleted. So an application makes it again.
      const gone = await ben.call('GET', `${base}/queues/return-processing`)
      expect(gone.status).toBe(404)
      await store.hset(note.replace(/note$/, 'return-processing:meta'), 'version', 'bullmq')
      store.disconnect()
      await walk(ben, [
        ['DELETE', `${base}/queues/return-processing`, { confirmName: 'return-processing' }],
      ])
    })

    it('shows and changes alerts', async () => {
      const cem = await visit(server)
      const base = `/api/c/${cem.connectionId}`
      const [rule] = (await cem.call('GET', `${base}/alerts/rules`)).body.rules
      const { events } = (await cem.call('GET', '/api/alerts/events')).body
      const firing = events.find(({ status }: { status: string }) => status === 'firing')
      const db = await getDb()
      const [delivery] = await db
        .update(alertDelivery)
        .set({ status: 'failed' })
        .where(eq(alertDelivery.alertEventId, firing.id))
        .returning()
      const event = `${base}/alerts/events/${firing.id}`
      const newRule = {
        name: 'Slow queue',
        type: 'failure_threshold',
        queueName: 'order-processing',
        config: { count: 5, windowMinutes: 5 },
      }

      await walk(cem, [
        ['GET', `${base}/alerts/suggestions`],
        ['GET', `${base}/alerts/rules`],
        ['POST', `${base}/alerts/rules`, newRule],
        ['PATCH', `${base}/alerts/rules/${rule.id}`, { cooldownMinutes: 5 }],
        ['POST', `${base}/alerts/rules/${rule.id}/snooze`, { minutes: 5 }],
        ['DELETE', `${base}/alerts/rules/${rule.id}/snooze`],
        ['POST', `${base}/alerts/rules/${rule.id}/test`],
        ['POST', `${base}/alerts/webhooks/test`, { url: 'https://hooks.example.com/x' }],
        ['GET', `${base}/alerts/events`],
        ['POST', `${event}/deliveries/${delivery?.id}/retry`],
        ['POST', `${event}/acknowledge`],
        ['DELETE', `${event}/acknowledge`],
        ['POST', `/api/alerts/events/${firing.id}/acknowledge`],
        ['DELETE', `/api/alerts/events/${firing.id}/acknowledge`],
        ['POST', `${event}/resolve`],
        ['POST', `${base}/alerts/events/resolve-bulk`, { eventIds: [firing.id] }],
        ['DELETE', `${base}/alerts/rules/${rule.id}`],
      ])
    })

    it('leaves nothing out', () => {
      // The same as the one below its connection, which has already resolved the only incident.
      untried.delete('POST /api/alerts/events/[^/]+/resolve')
      expect([...untried]).toEqual([])
    })
  })

  it('raises alerts, and sends nothing', async () => {
    const sent = [spyOn(http, 'request'), spyOn(https, 'request'), spyOn(globalThis, 'fetch')]
    const mail = spyOn(email, 'sendAlertNotificationEmail')
    try {
      const rule = await ann.call('POST', `${base}/alerts/rules`, {
        name: 'Any failure',
        type: 'failure_threshold',
        queueName: 'payment-processing',
        config: { count: 1, windowMinutes: 60 },
        notificationChannels: [
          { type: 'webhook', url: 'https://hooks.example.com/x' },
          { type: 'email', target: 'someone@example.com' },
        ],
      })
      expect(rule.status).toBeLessThan(300)
      const ruleId = rule.body.rule?.id ?? rule.body.id
      const test = await ann.call('POST', `${base}/alerts/rules/${ruleId}/test?deliver=true`)
      expect(test.body.webhookTests?.[0]?.success).toBe(true)

      const event = await until(async () => {
        await runPollCycle()
        const { events } = (await ann.call('GET', '/api/alerts/events')).body
        return events.find(({ alertRuleId }: { alertRuleId: string }) => alertRuleId === ruleId)
      })
      await processDueAlertDeliveries()
      const { events } = (await ann.call('GET', `${base}/alerts/events`)).body
      const { deliveries } = events.find(({ id }: { id: string }) => id === event.id)
      expect(deliveries).toHaveLength(2)
      for (const delivery of deliveries) {
        expect(delivery.status).toBe('delivered')
        expect(delivery.providerMetadata.simulated).toBe(true)
      }
      for (const spy of [...sent, mail]) expect(spy).not.toHaveBeenCalled()
    } finally {
      for (const spy of [...sent, mail]) spy.mockRestore()
    }
  })

  it('answers a burst, and then asks to wait', async () => {
    const answers = await Promise.all(
      Array.from({ length: 30 }, () => ann.call('GET', `${base}/queues`))
    )
    expect(new Set(answers.map(({ status }) => status))).toEqual(new Set([200]))

    // More at once than any page asks for.
    const crowd = await Promise.all(
      Array.from({ length: 300 }, () => ann.call('GET', '/api/connections'))
    )
    const refused = crowd.filter(({ status }) => status === 429)
    expect(refused.length).toBeGreaterThan(200)
    expect(Number(refused[0]?.headers.get('retry-after'))).toBeGreaterThan(0)
  })
})

describe.skipIf(!hasKvStore)('what one visitor can store', () => {
  let server: TestServer
  beforeAll(async () => {
    server = await startTestServer({ DURABULL_DEMO_ACCOUNTS: 4 })
  })
  afterAll(() => server?.stop())

  /** Sends one change after the other, as if there was enough time in between. */
  const repeat = async (
    visitor: Visitor,
    method: string,
    path: string,
    body: (index: number) => unknown,
    limit: number
  ) => {
    const start = Date.now()
    try {
      for (let index = 0; index < limit; index += 1) {
        setSystemTime(start + index * 2_000)
        const answer = await visitor.call(
          method,
          `/api/c/${visitor.connectionId}/${path}`,
          body(index)
        )
        if (answer.status >= 300) return { index, ...answer }
      }
      return { index: limit, status: 0, body: null }
    } finally {
      setSystemTime()
    }
  }
  const rule = {
    name: 'x',
    type: 'failure_threshold',
    queueName: 'order-processing',
    config: { count: 1_000, windowMinutes: 5 },
  }

  it('is forty rules and schedules', async () => {
    const ann = await visit(server)
    const rules = await repeat(ann, 'POST', 'alerts/rules', () => rule, 60)
    expect(rules).toMatchObject({ index: 40, status: 403, body: { code: 'demo_restricted' } })
    const schedule = await repeat(
      ann,
      'POST',
      'scheduled-jobs/queue/order-processing',
      () => ({ schedulerId: 'x', name: 'x', schedule: { type: 'cron', pattern: '0 3 * * *' } }),
      1
    )
    expect(schedule.status).toBe(403)
  })

  it('is a schedule that runs in every month', async () => {
    const eve = await visit(server)
    const path = `/api/c/${eve.connectionId}/scheduled-jobs/queue/order-processing`
    const never = { name: 'x', schedule: { type: 'cron', pattern: '0 0 31 2 *' } }
    const refused = { status: 400, body: { code: 'demo_restricted' } }
    expect(await eve.call('POST', path, { ...never, schedulerId: 'x' })).toMatchObject(refused)
    const before = (await eve.call('GET', path)).body
    const [{ schedulerId }] = before.scheduledJobs
    expect(await eve.call('PUT', `${path}/${schedulerId}`, never)).toMatchObject(refused)
    expect((await eve.call('GET', path)).body.total).toBe(before.total)
  })

  it('is two megabytes, where new data for many jobs counts for each of them', async () => {
    const ben = await visit(server)
    const jobIds = Array.from({ length: 100 }, (_, index) => `none-${index}`)
    const data = { jobIds, jobData: { text: 'x'.repeat(6_000) } }
    const filled = await repeat(ben, 'POST', 'queues/order-processing/jobs/invoke', () => data, 10)
    expect(filled).toMatchObject({ index: 2, status: 413, body: { code: 'demo_too_large' } })
  })

  it('is 1,500 jobs', async () => {
    const cem = await visit(server)
    const jobIds = Array.from({ length: 100 }, (_, index) => `none-${index}`)
    const added = await repeat(
      cem,
      'POST',
      'queues/order-processing/jobs/invoke',
      () => ({ jobIds }),
      20
    )
    expect(added).toMatchObject({ index: 15, status: 403, body: { code: 'demo_restricted' } })
  })
})

describe.skipIf(!hasKvStore)('lending demo accounts', () => {
  let server: TestServer

  const start = (headers: Record<string, string> = {}) =>
    send(server, `${DEMO}/api/demo/start`, { method: 'POST', headers: { Origin: APP, ...headers } })
  const demoOrganizations = async () => {
    const db = await getDb()
    const rows = await db.select({ id: organization.id }).from(organization)
    return rows.filter(({ id }) => id.startsWith('durabull-demo-')).length
  }

  beforeAll(async () => {
    server = await startTestServer({ DURABULL_DEMO_ACCOUNTS: 2, TRUST_PROXY: true })
  })
  afterAll(() => server?.stop())

  it('returns to the running demo, starts over and ends', async () => {
    const ann = await visit(server)
    const again = await start({ Cookie: ann.cookie })
    expect(again.headers.get('location')).toBe(ann.started.headers.get('location'))
    expect(await demoOrganizations()).toBe(1)

    const restarted = await ann.call('POST', '/api/demo/restart')
    expect(restarted.body.url).toStartWith(`${DEMO}/demo-`)
    expect(restarted.body.url).not.toBe(ann.started.headers.get('location'))
    expect((await ann.call('GET', '/api/connections')).status).toBe(401)
    expect(await demoOrganizations()).toBe(1)

    const cookie = restarted.headers.get('set-cookie')?.split(';')[0] ?? ''
    await send(server, `${DEMO}/api/auth/sign-out`, {
      method: 'POST',
      headers: { Cookie: cookie, Origin: DEMO },
    })
    expect(await demoOrganizations()).toBe(0)
  })

  it('keeps the running demo when there is no other to start over with', async () => {
    const ann = await visit(server)
    const pressure = spyOn(PressureGauge.prototype, 'read').mockReturnValue('tight')
    try {
      const refused = await ann.call('POST', '/api/demo/restart')
      expect(refused.status).toBe(429)
      expect(refused.body.message).toContain('This one goes on')
      expect((await ann.call('GET', '/api/connections')).status).toBe(200)
    } finally {
      pressure.mockRestore()
    }
    const restarted = await ann.call('POST', '/api/demo/restart')
    expect(restarted.body.url).toStartWith(`${DEMO}/demo-`)
    const cookie = restarted.headers.get('set-cookie')?.split(';')[0] ?? ''
    await ann.call('POST', '/api/auth/sign-out', undefined, { Cookie: cookie })
    expect(await demoOrganizations()).toBe(0)
  })

  it('leads to the demo in the browser when every account is taken', async () => {
    const [ann, ben] = [await visit(server), await visit(server)]
    const third = await start()
    expect(third.status).toBe(303)
    expect(third.headers.get('location')).toBe(`${APP}/~demo`)
    expect(third.headers.get('set-cookie')).toBeNull()

    await ann.call('POST', '/api/auth/sign-out')
    const next = await visit(server)
    expect(next.connectionId).toBeTruthy()
    await next.call('POST', '/api/auth/sign-out')
    await ben.call('POST', '/api/auth/sign-out')
  })

  it.each([
    ['one address', () => '203.0.113.7'],
    // A household gets a whole /64 of them.
    ['one IPv6 network', (index: number) => `2001:db8:1:2::${index + 1}`],
  ])('does not let %s start demos all day', async (_name, address) => {
    const places = []
    for (let index = 0; index < 12; index += 1) {
      const started = await start({ 'CF-Connecting-IP': address(index) })
      places.push(started.headers.get('location'))
      const cookie = started.headers.get('set-cookie')?.split(';')[0]
      if (cookie) {
        await send(server, `${DEMO}/api/auth/sign-out`, {
          method: 'POST',
          headers: { Cookie: cookie, Origin: DEMO },
        })
      }
    }
    expect(places.filter((place) => place === `${APP}/~demo`)).toHaveLength(2)
  })

  it('removes the accounts of a server that was stopped without warning, and no customers', async () => {
    const db = await getDb()
    const longAgo = new Date(Date.now() - 24 * 60 * 60_000)
    await db.insert(organization).values([
      { id: 'durabull-demo-org-old', name: 'Old', slug: 'demo-old', createdAt: longAgo },
      { id: 'durabull-demo-org-new', name: 'New', slug: 'demo-new', createdAt: new Date() },
      { id: 'customer', name: 'Customer', slug: 'customer', createdAt: longAgo },
    ])
    const { removeLeftovers } = await import('./accounts')
    await removeLeftovers()
    const left = await db.select({ id: organization.id }).from(organization)
    expect(left.map(({ id }) => id).sort()).toEqual(['customer', 'durabull-demo-org-new'])
    await demoAccountRepository.remove({ organizationId: 'durabull-demo-org-new' })
    expect(await demoAccountRepository.remove({ organizationId: 'customer' })).toBe(0)
    await db.delete(organization).where(eq(organization.id, 'customer'))
  })
})
