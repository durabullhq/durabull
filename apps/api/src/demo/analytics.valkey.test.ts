import { afterAll, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout } from 'bun:test'
import { recordPosthogForTests } from '../lib/test-posthog'
import { demoAnalyticsSent, resetDemoAnalyticsBudgets } from './analytics'
import { APP, DEMO, hasKvStore, send, startTestServer, type TestServer } from './test-server'

setDefaultTimeout(30_000)

const POSTHOG_COOKIE = `ph_phc_test_posthog=${encodeURIComponent(
  JSON.stringify({ distinct_id: 'visitor-1', $sesid: [1, 'session-1', 1] })
)}`

describe.skipIf(!hasKvStore)('the statistics about demo visits', () => {
  let server: TestServer
  let posthog: ReturnType<typeof recordPosthogForTests>

  beforeAll(async () => {
    server = await startTestServer({ POSTHOG_KEY: 'phc_test', DURABULL_DEMO_ACCOUNTS: 2 })
    posthog = recordPosthogForTests()
  })
  afterAll(async () => {
    await server?.stop()
    posthog?.stop()
  })
  beforeEach(() => {
    posthog.sent = []
    posthog.isDown = false
    resetDemoAnalyticsBudgets()
  })

  const events = async (name: string) => {
    await demoAnalyticsSent()
    return posthog.sent.filter(({ event }) => event === name).map(({ properties }) => properties)
  }
  const start = async (cookie = '') => {
    const answer = await send(server, `${DEMO}/api/demo/start`, {
      method: 'POST',
      headers: { Origin: APP, Cookie: cookie },
    })
    const visit = answer.headers.get('set-cookie')?.split(';')[0] ?? ''
    const call = (method: string, path: string, body?: unknown) =>
      send(server, `${DEMO}${path}`, {
        method,
        body,
        headers: { Origin: DEMO, Cookie: [visit, cookie].filter(Boolean).join('; ') },
      })
    return { location: answer.headers.get('location') ?? '', call }
  }

  it('follows one person from the site through the demo', async () => {
    const { call } = await start(POSTHOG_COOKIE)
    const [started] = await events('demo_visit_started')
    expect(started).toMatchObject({
      distinct_id: 'visitor-1',
      $session_id: 'session-1',
      $process_person_profile: false,
      surface: 'demo',
      demo_kind: 'live',
      demo_entry: 'site',
      demo_linked: true,
      demo_accounts_in_use: 1,
    })

    const connectionId = (await call('GET', '/api/connections')).body.connections[0].id
    const pause = (queue: string) => call('POST', `/api/c/${connectionId}/queues/${queue}/pause`)
    expect((await pause('payment-processing')).status).toBe(200)
    expect((await pause('no-such-queue')).status).toBe(404)
    await call('POST', '/api/demo/agent')
    await call('POST', '/api/demo/restart')
    expect(await events('demo_visit_ended')).toMatchObject([
      {
        distinct_id: 'visitor-1',
        demo_reason: 'restart',
        demo_entry: 'site',
        demo_changes: 1,
        demo_agent: 'offered',
        demo_engaged_minutes: 0,
      },
    ])
    expect((await events('demo_visit_started'))[1]).toMatchObject({
      distinct_id: 'visitor-1',
      demo_entry: 'restart',
    })

    // Nothing that says which account it was, or that counts as a customer.
    const everything = JSON.stringify(posthog.sent)
    for (const secret of ['durabull-demo-', connectionId, 'deployment', '$groups']) {
      expect(everything).not.toContain(secret)
    }
  })

  it('counts who cannot be linked, and who is turned away', async () => {
    const { call } = await start()
    const [unknown] = await events('demo_visit_started')
    expect(unknown).toMatchObject({ demo_linked: false })
    expect(unknown?.distinct_id).toMatch(/^[0-9a-f-]{36}$/)

    // The visit of the test before still has the other account.
    const refused = await start(POSTHOG_COOKIE)
    expect(refused.location).toEndWith('/~demo')
    expect(await events('demo_visit_refused')).toMatchObject([
      { distinct_id: 'visitor-1', demo_reason: 'full', demo_accounts_in_use: 2 },
    ])

    // Whoever only causes refusals does not cost more than this, and does not hide the visits.
    await Promise.all(Array.from({ length: 150 }, () => start()))
    expect(await events('demo_visit_refused')).toHaveLength(100)
    await call('POST', '/api/auth/sign-out')
    expect(await events('demo_visit_ended')).toMatchObject([{ demo_reason: 'left' }])
  })

  it('does not depend on PostHog', async () => {
    posthog.isDown = true
    const { location, call } = await start(POSTHOG_COOKIE)
    expect(location).toContain('/demo-')
    expect((await call('POST', '/api/auth/sign-out')).status).toBe(200)
    await demoAnalyticsSent()
  })

  it('lets the page report through the app, and not through the demo hostname', async () => {
    const { posthog, telemetry } = (await send(server, `${DEMO}/api/app/config`)).body
    expect(posthog).toMatchObject({ enabled: true, key: 'phc_test', host: `${APP}/ingest` })
    expect(telemetry.enabled).toBe(false)
    expect((await send(server, `${DEMO}/ingest/e/`, { method: 'POST' })).status).toBe(404)
  })

  it('records a signup once the account exists, and never one on the demo hostname', async () => {
    const signUp = (origin: string, password: string) =>
      send(server, `${origin}/api/auth/sign-up/email`, {
        method: 'POST',
        headers: { Origin: origin },
        body: { name: 'New', email: 'new@example.com', password },
      })
    expect((await signUp(APP, 'short')).status).toBe(400)
    expect((await signUp(DEMO, 'long enough 1')).status).toBe(403)
    const created = await signUp(APP, 'long enough 1')
    expect(created.status).toBe(200)
    await Bun.sleep(50)
    expect(await events('user_created')).toMatchObject([
      {
        distinct_id: created.body.user.id,
        auth_method: 'email',
        deployment: 'cloud',
        $process_person_profile: true,
      },
    ])
    expect(JSON.stringify(posthog.sent)).not.toContain('new@example.com')
  })
})
