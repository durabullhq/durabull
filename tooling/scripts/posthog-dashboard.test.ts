import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { syncDashboard } from './posthog-dashboard'
import { demoDashboard } from './posthog-demo-dashboard'

const OURS = { id: 7, name: 'Durabull', api_token: 'phc_ours' }
const THEIRS = { id: 8, name: 'Another company', api_token: 'phc_theirs' }

describe('creating a PostHog dashboard', () => {
  const originalFetch = globalThis.fetch
  let calls: string[]
  let projects: (typeof OURS)[]
  let insights: { id: number; name: string }[]
  /** The text of the one query that PostHog refuses. */
  let refused: string | null

  beforeEach(() => {
    calls = []
    projects = [THEIRS, OURS]
    insights = []
    refused = null
    let dashboard: { id: number; name: string } | null = null
    globalThis.fetch = (async (url: string, { method, body }: RequestInit) => {
      const path = new URL(url).pathname.replace(/^\/api/, '')
      const input = body ? JSON.parse(String(body)) : null
      calls.push(`${method} ${path}`)
      if (path === '/projects/') return Response.json({ results: projects })
      if (path === '/projects/8/') return Response.json(THEIRS)
      if (path.endsWith('/query/')) {
        return JSON.stringify(input.query) === refused
          ? Response.json({ detail: 'Unknown field' }, { status: 400 })
          : Response.json({ results: [] })
      }
      if (path.endsWith('/dashboards/')) {
        if (method === 'GET') return Response.json({ results: dashboard ? [dashboard] : [] })
        dashboard = { id: 1, name: input.name }
        return Response.json(dashboard)
      }
      if (path.endsWith('/insights/')) {
        expect(input.dashboards).toEqual([1])
        insights.push({ id: insights.length + 100, name: input.name })
        return Response.json(insights.at(-1))
      }
      return Response.json({ id: 1, tiles: insights.map((insight) => ({ insight })) })
    }) as unknown as typeof fetch
  })
  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  const sync = (more = {}) =>
    syncDashboard(demoDashboard, {
      personalApiKey: 'phx_test',
      projectToken: OURS.api_token,
      log: () => {},
      ...more,
    })

  it('does nothing in a project that Durabull does not report to', async () => {
    projects = [THEIRS]
    await expect(sync()).rejects.toThrow('Nothing was changed. It reaches: Another company')
    expect(calls).toEqual(['GET /projects/'])
    // Not even when somebody names that project, or when our own token is not known.
    await expect(sync({ projectId: '8' })).rejects.toThrow('Nothing was changed')
    await expect(sync({ projectToken: '' })).rejects.toThrow('Nothing was changed')
    expect(calls).toEqual(['GET /projects/', 'GET /projects/8/', 'GET /projects/'])
  })

  it('creates everything once, and updates it when it runs again', async () => {
    expect(await sync()).toEqual({ url: 'https://us.posthog.com/project/7/dashboard/1' })
    expect(insights.map(({ name }) => name)).toEqual(demoDashboard.insights.map(({ name }) => name))

    calls = []
    await sync()
    expect(insights).toHaveLength(demoDashboard.insights.length)
    expect(calls.filter((call) => call.startsWith('POST') && !call.endsWith('/query/'))).toEqual([])
    expect(calls.filter((call) => call.startsWith('PATCH /projects/7/insights/'))).toHaveLength(
      demoDashboard.insights.length
    )
    expect(calls.join()).not.toContain('/projects/8/')
  })

  it('changes nothing when it only checks, or when PostHog refuses a query', async () => {
    expect(await sync({ checkOnly: true })).toEqual({ url: null })
    refused = JSON.stringify(demoDashboard.insights.at(-1)?.query.source)
    await expect(sync()).rejects.toThrow('Unknown field')
    expect(calls.filter((call) => /dashboards|insights/.test(call))).toEqual([])
  })
})

it('finds its insights by name, so every name is there once', () => {
  const names = demoDashboard.insights.map(({ name }) => name)
  expect(new Set(names).size).toBe(names.length)
})

it('counts whoever was turned away as somebody who got the browser demo', () => {
  const queries = demoDashboard.insights
    .map(({ query }) => (query.source as { query?: string }).query ?? '')
    .filter((query) => query.includes('used_browser'))
  expect(queries).toHaveLength(2)
  for (const query of queries) {
    expect(query).toMatch(/event IN \([^)]*'demo_visit_refused'/)
    expect(query).toContain(
      "minIf(timestamp, (event = 'demo_opened' AND properties.demo_kind = 'browser' OR event = 'demo_visit_refused'))"
    )
  }
})
