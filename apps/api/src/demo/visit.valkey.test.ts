import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout, spyOn } from 'bun:test'
import http from 'node:http'
import https from 'node:https'
import { demoAccountRepository, eq, getDb, organization } from '@durabull/dal'
import * as email from '@durabull/email'
import { __alertMonitorTestUtils } from '../lib/alert-monitor'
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

  it('offers every action the gate allows, within the rights the store gives', async () => {
    const queue = `${base}/queues/order-processing`
    const schedule = `${base}/scheduled-jobs/queue/order-processing`
    const failed = (await ann.call('GET', `${base}/queues/payment-processing/jobs?status=failed`))
      .body.jobs
    const job = `${base}/queues/payment-processing/jobs/${encodeURIComponent(failed[0].id)}`
    const nightly = {
      name: 'tidy-up',
      data: {},
      schedule: { type: 'cron', pattern: '0 3 * * *' },
    }
    const { rules } = (await ann.call('GET', `${base}/alerts/rules`)).body
    const steps: [string, string, unknown?][] = [
      ['GET', '/api/connections'],
      ['GET', `/api/connections/${ann.connectionId}`],
      ['GET', '/api/team/members'],
      ['GET', '/api/activity/export'],
      ['GET', '/api/alerts/summary'],
      ['GET', '/api/alerts/destinations'],
      ['GET', '/api/alerts/webhook-destinations'],
      ['GET', '/api/alerts/integrations/linear'],
      ['GET', '/api/integrations/slack'],
      ['GET', `${base}/queues/discovery`],
      ['POST', `${base}/queues/discovery`],
      ['GET', queue],
      ['GET', `${queue}/metrics`],
      ['GET', `${queue}/history`],
      ['GET', `${queue}/flow-controls`],
      ['GET', `${queue}/can-delete`],
      ['GET', `${base}/queues/payment-processing/failed-groups`],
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
      ['POST', `${base}/queues/payment-processing/jobs/retry`, { jobIds: [failed[1].id] }],
      ['POST', `${base}/queues/payment-processing/jobs/remove`, { jobIds: [failed[2].id] }],
      ['POST', `${queue}/jobs`, { name: 'place-order', data: { id: 1 } }],
      ['POST', `${queue}/pause`],
      ['POST', `${queue}/jobs`, { name: 'place-order', data: { id: 2 }, opts: { delay: 60_000 } }],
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
      ['GET', `${base}/redis-keys/search?pattern=*order*`],
      ['GET', `${base}/alerts/suggestions`],
      ['PATCH', `${base}/alerts/rules/${rules[0].id}`, { cooldownMinutes: 5 }],
      ['POST', `${base}/alerts/rules/${rules[0].id}/snooze`, { minutes: 5 }],
      ['DELETE', `${base}/alerts/rules/${rules[0].id}/snooze`],
      ['POST', `${base}/queues/webhook-dispatch/obliterate`],
    ]
    for (const [method, path, body] of steps) {
      const answer = await ann.call(method, path, body)
      // Conflicts and the like are answers too. A 403 or 500 would be the gate or the store.
      const refused = answer.status === 401 || answer.status === 403 || answer.status >= 500
      expect({ method, path, refused, body: refused ? answer.body : null }).toEqual({
        method,
        path,
        refused: false,
        body: null,
      })
      expect(answer.status).not.toBe(404)
    }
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

  it('limits how much one visitor can ask for and store', async () => {
    const schedule = `${base}/scheduled-jobs/queue/order-processing`
    const often = await ann.call('POST', schedule, {
      schedulerId: 'often',
      name: 'x',
      schedule: { type: 'every', everyMs: 1_000 },
    })
    expect(often.status).toBe(400)

    const answers = await Promise.all(
      Array.from({ length: 300 }, () => ann.call('GET', '/api/connections'))
    )
    const refused = answers.filter(({ status }) => status === 429)
    expect(refused.length).toBeGreaterThan(50)
    expect(Number(refused[0]?.headers.get('retry-after'))).toBeGreaterThan(0)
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

  it('does not let one address start demos all day', async () => {
    const from = { 'CF-Connecting-IP': '203.0.113.7' }
    const places = []
    for (let index = 0; index < 12; index += 1) {
      const started = await start(from)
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
