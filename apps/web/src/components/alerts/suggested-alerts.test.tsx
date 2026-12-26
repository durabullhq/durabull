import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ComponentProps, ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SuggestedAlerts } from '@/components/alerts/suggested-alerts'
import { setTestEntitlement } from '@/test/entitlement'

const { trackEventMock, toastMock, state } = vi.hoisted(() => ({
  trackEventMock: vi.fn(),
  toastMock: { success: vi.fn(), error: vi.fn() },
  state: {} as {
    connection: Record<string, unknown>
    connectionContext: Record<string, unknown>
    config: { authless: boolean; email?: { enabled: boolean } }
  },
}))

vi.mock('@durabull/analytics/browser', () => ({ trackEvent: trackEventMock }))
vi.mock('sonner', () => ({ toast: toastMock }))
vi.mock('@/components/connection-provider', () => ({
  useConnection: () => ({ connections: [state.connection], ...state.connectionContext }),
}))
vi.mock('@/hooks/use-organization', () => ({
  useActiveOrganization: () => ({ data: { id: 'org-1' } }),
}))
vi.mock('@/hooks/use-auth', () => ({
  useAuth: () => ({ user: { email: 'me@example.com' } }),
}))
vi.mock('@/hooks/use-app-config', () => ({
  useAppConfig: () => ({ config: state.config, isLoading: false }),
}))
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to }: { children?: ReactNode; to?: string }) => <a href={to}>{children}</a>,
  useParams: () => ({ orgSlug: 'acme' }),
}))

type RuleBody = {
  name: string
  type: string
  config: Record<string, unknown>
  queueFilterMode: string | null
  filterQueueNames: string[]
  notificationChannels: unknown[]
  onlyIfMissing?: boolean
}

/** A small server: the real hooks and request code run against it. */
const server = {
  rules: [] as Array<RuleBody & { id: string }>,
  destinations: [] as Array<Record<string, unknown>>,
  hasSchedules: false,
  posted: [] as RuleBody[],
  /** Decides about one create request; undefined creates the rule. */
  respond: undefined as
    | ((body: RuleBody) => Response | undefined | Promise<Response | undefined>)
    | undefined,
}

const json = (body: unknown, status = 200) => Response.json(body, { status })

async function fetchStub(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = input instanceof Request ? input.url : String(input)
  const method = init?.method ?? (input instanceof Request ? input.method : 'GET')
  const path = new URL(url, 'http://localhost').pathname
  if (path.endsWith('/alerts/suggestions')) return json({ hasSchedules: server.hasSchedules })
  if (path.endsWith('/alerts/destinations')) return json({ destinations: server.destinations })
  if (path.endsWith('/alerts/rules') && method === 'GET') return json({ rules: server.rules })
  if (path.endsWith('/alerts/rules') && method === 'POST') {
    const body = JSON.parse(String(init?.body)) as RuleBody
    server.posted.push(body)
    const answer = await server.respond?.(body)
    if (answer) return answer
    const existing = server.rules.find((rule) => rule.type === body.type)
    if (existing) return json({ rule: existing, created: false })
    const rule = { ...body, id: `rule-${server.rules.length}` }
    server.rules.push(rule)
    return json({ rule, created: true }, 201)
  }
  throw new Error(`Unexpected request: ${method} ${path}`)
}

const destination = (overrides: Record<string, unknown> = {}) => ({
  id: 'dest-1',
  name: 'Ops channel',
  type: 'slack',
  enabled: true,
  inUseByRuleCount: 0,
  config: {},
  ...overrides,
})

const newClient = () =>
  new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })

function show(
  props: Partial<ComponentProps<typeof SuggestedAlerts>> = {},
  queryClient = newClient()
) {
  const ui = (next: Partial<ComponentProps<typeof SuggestedAlerts>>) => (
    <QueryClientProvider client={queryClient}>
      <SuggestedAlerts
        orgSlug="acme"
        connectionId="conn-1"
        placement="incidents"
        {...props}
        {...next}
      />
    </QueryClientProvider>
  )
  const view = render(ui({}))
  return { ...view, update: (next: typeof props) => view.rerender(ui(next)) }
}

const confirmButton = (name: RegExp = /^Turn on \d/) => screen.findByRole('button', { name })
const postedTypes = () => server.posted.map((rule) => rule.type)

/** Lets the queries settle, for tests that expect nothing to appear. */
async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 30))
}

beforeEach(() => {
  localStorage.clear()
  trackEventMock.mockReset()
  toastMock.success.mockReset()
  Object.assign(server, {
    rules: [],
    destinations: [],
    hasSchedules: false,
    posted: [],
    respond: undefined,
  })
  state.connection = { id: 'conn-1', name: 'Production', enabled: true, suspended: false }
  state.connectionContext = {}
  state.config = { authless: false, email: { enabled: true } }
  vi.stubGlobal('fetch', vi.fn(fetchStub))
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('SuggestedAlerts', () => {
  it('preselects the suggestions and creates nothing before the user confirms', async () => {
    const user = userEvent.setup()
    show()

    const confirm = await confirmButton()
    expect(confirm).toHaveTextContent('Turn on 3 alerts')
    for (const box of screen.getAllByRole('checkbox')) expect(box).toBeChecked()
    expect(screen.getByRole('checkbox', { name: 'Failure spike' })).toHaveAccessibleDescription(
      /jobs fail in one queue within .* bad deploy/
    )
    expect(server.posted).toEqual([])

    await user.click(confirm)
    await waitFor(() => expect(toastMock.success).toHaveBeenCalledTimes(1))
    expect(postedTypes()).toEqual(['failure_threshold', 'workers_missing', 'backlog'])
    for (const rule of server.posted) {
      expect(rule).toMatchObject({
        onlyIfMissing: true,
        filterQueueNames: [],
        notificationChannels: [{ type: 'email', target: 'me@example.com' }],
      })
    }
    expect(screen.queryByRole('region', { name: 'Suggested alerts' })).toBeNull()
  })

  it('creates only what is selected', async () => {
    const user = userEvent.setup()
    show()
    await confirmButton()
    await user.click(screen.getByRole('checkbox', { name: 'Failure spike' }))
    await user.click(screen.getByRole('checkbox', { name: 'Growing backlog' }))
    await user.click(await confirmButton(/^Turn on 1 alert$/))
    await waitFor(() => expect(toastMock.success).toHaveBeenCalled())
    expect(postedTypes()).toEqual(['workers_missing'])
  })

  it('suggests missed schedules for a connection that has schedules', async () => {
    server.hasSchedules = true
    show()
    expect(await confirmButton()).toHaveTextContent('Turn on 4 alerts')
    expect(screen.getByText(/scheduled job has not started/)).toBeInTheDocument()
  })

  it('sets the backlog above what the loaded queue list shows, without another request', async () => {
    const queryClient = newClient()
    const jobCounts = { waiting: 4000, prioritized: 0 }
    queryClient.setQueryData(['queues', 'conn-1', {}], {
      queues: [{ jobCounts }],
      totalJobCounts: jobCounts,
    })
    // Another connection's list must not count.
    queryClient.setQueryData(['queues', 'conn-2', {}], {
      queues: [],
      totalJobCounts: { waiting: 900_000, prioritized: 0 },
    })
    show({}, queryClient)
    await confirmButton()
    expect(screen.getByText(/^8,000 or more jobs/)).toBeInTheDocument()
    const asked = vi.mocked(fetch).mock.calls.map(([input]) => String(input))
    expect(asked.some((url) => url.includes('/queues'))).toBe(false)
  })

  describe('who is told', () => {
    it('offers the saved destination most rules use first, then the own email', async () => {
      const user = userEvent.setup()
      server.destinations = [
        destination(),
        destination({ id: 'dest-2', name: 'Pager', type: 'webhook', inUseByRuleCount: 4 }),
        destination({ id: 'dest-3', name: 'Off', enabled: false }),
      ]
      show()
      await confirmButton()
      const select = screen.getByRole('combobox', { name: 'Send messages to' })
      expect(
        within(select)
          .getAllByRole('option')
          .map((option) => option.textContent)
      ).toEqual([
        'Pager',
        'Ops channel',
        'Email to me@example.com',
        'Nobody, only show them in Durabull',
      ])
      await user.selectOptions(select, 'Ops channel')
      await user.click(await confirmButton())
      await waitFor(() => expect(toastMock.success).toHaveBeenCalled())
      expect(JSON.stringify(server.posted[0].notificationChannels)).toContain('dest-1')
    })

    it('leaves out destinations the plan does not allow or has paused', async () => {
      server.destinations = [
        destination({ type: 'webhook', name: 'Hook' }),
        destination({ id: 'dest-2', type: 'email', name: 'Paused inbox' }),
      ]
      setTestEntitlement({
        plan: 'free',
        usage: { 'alerts.enabled': 0 },
        paused: [{ kind: 'alert_destination', id: 'dest-2' }],
      })
      show()
      await confirmButton()
      expect(screen.queryByRole('option', { name: 'Hook' })).toBeNull()
      expect(screen.queryByRole('option', { name: 'Paused inbox' })).toBeNull()
      expect(screen.getByRole('option', { name: /me@example.com/ })).toBeInTheDocument()
    })

    it.each([
      ['email is not set up', { authless: false, email: { enabled: false } }],
      ['there are no accounts', { authless: true, email: { enabled: true } }],
      ['the server is older', { authless: false }],
    ])('says that nobody is told, and where to change it, when %s', async (_, config) => {
      const user = userEvent.setup()
      state.config = config
      server.destinations = config.authless ? [] : [destination({ type: 'email', name: 'Inbox' })]
      show()
      const confirm = await confirmButton()
      expect(screen.queryByRole('combobox')).toBeNull()
      expect(screen.getByRole('link', { name: 'Set up a destination' })).toHaveAttribute(
        'href',
        '/$orgSlug/c/$connectionId/alerts/destinations'
      )
      await user.click(confirm)
      await waitFor(() => expect(toastMock.success).toHaveBeenCalled())
      expect(server.posted[0].notificationChannels).toEqual([])
    })
  })

  describe('plan limits', () => {
    it('selects what fits and lets the user swap', async () => {
      const user = userEvent.setup()
      setTestEntitlement({ plan: 'free', usage: { 'alerts.enabled': 1 } })
      show()
      expect(await confirmButton()).toHaveTextContent('Turn on 2 alerts')
      expect(screen.getByText(/room for 2 more alert rules/)).toBeInTheDocument()
      expect(screen.getByRole('link', { name: 'Upgrade to Team' })).toBeInTheDocument()

      const backlog = screen.getByRole('checkbox', { name: 'Growing backlog' })
      expect(backlog).toBeDisabled()
      await user.click(screen.getByRole('checkbox', { name: 'Failure spike' }))
      expect(backlog).toBeEnabled()
      await user.click(backlog)
      await user.click(await confirmButton(/^Turn on 2/))
      await waitFor(() => expect(toastMock.success).toHaveBeenCalled())
      expect(postedTypes()).toEqual(['workers_missing', 'backlog'])
    })

    it('explains a full plan on the alert pages and stays off the queues page', async () => {
      setTestEntitlement({ plan: 'free', usage: { 'alerts.enabled': 3 } })
      const alerts = show()
      expect(await screen.findByTestId('limit-reached-note')).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /Turn on/ })).toBeNull()
      expect(screen.queryByRole('combobox')).toBeNull()
      expect(screen.getByRole('button', { name: 'Not now' })).toBeEnabled()
      alerts.unmount()

      const queues = show({ placement: 'queues' })
      await settle()
      expect(queues.container).toBeEmptyDOMElement()
    })

    it('stops at a plan refusal instead of asking again for every rule', async () => {
      const user = userEvent.setup()
      server.respond = (body) =>
        body.type === 'failure_threshold'
          ? undefined
          : json(
              {
                code: 'plan_limit_reached',
                error: 'Your plan includes 3 alert rules.',
                limit: 'alerts.enabled',
                usage: 3,
                allowed: 3,
                requiredPlan: 'team',
              },
              409
            )
      show()
      await user.click(await confirmButton())
      expect(await screen.findByText(/1 of 3 alerts are on/)).toBeInTheDocument()
      expect(postedTypes()).toEqual(['failure_threshold', 'workers_missing'])
      expect(screen.getAllByText(/Not turned on: Your plan includes 3/)).toHaveLength(2)
    })
  })

  describe('when it is offered', () => {
    it.each([
      ['the connection has a rule', () => server.rules.push({ id: 'r' } as never)],
      ['the connection is disabled', () => Object.assign(state.connection, { enabled: false })],
      ['the plan paused it', () => Object.assign(state.connection, { suspended: true })],
      [
        'the user may only look',
        () => Object.assign(state.connectionContext, { canOperate: false }),
      ],
      ['the connection is unknown', () => Object.assign(state.connection, { id: 'other' })],
    ])('is not when %s', async (_, arrange) => {
      arrange()
      const { container } = show({ placement: 'rules' })
      await settle()
      expect(container).toBeEmptyDOMElement()
      expect(trackEventMock).not.toHaveBeenCalled()
    })

    it('waits for the queues, then stays while they reload', async () => {
      const { container, update } = show({ placement: 'queues', ready: false })
      await settle()
      expect(container).toBeEmptyDOMElement()
      expect(fetch).not.toHaveBeenCalled()
      update({ ready: true })
      await screen.findByRole('button', { name: 'Choose alerts' })
      update({ ready: false })
      expect(screen.getByRole('button', { name: 'Choose alerts' })).toBeInTheDocument()
    })

    it('remembers "Not now" for this connection and can be brought back', async () => {
      const user = userEvent.setup()
      const first = show({ placement: 'rules' })
      await user.click(await screen.findByRole('button', { name: 'Not now' }))
      expect(screen.queryByRole('checkbox')).toBeNull()
      first.unmount()

      const incidents = show({ placement: 'incidents' })
      await settle()
      expect(incidents.container).toBeEmptyDOMElement()
      incidents.unmount()

      state.connection = { ...state.connection, id: 'conn-2' }
      const other = show({ placement: 'incidents', connectionId: 'conn-2' })
      await confirmButton()
      other.unmount()

      state.connection = { ...state.connection, id: 'conn-1' }
      show({ placement: 'rules' })
      await user.click(await screen.findByRole('button', { name: 'Show suggested alerts' }))
      await confirmButton()
      expect(server.posted).toEqual([])
    })
  })

  describe('no duplicates', () => {
    it('sends one request per rule on a double click', async () => {
      const user = userEvent.setup()
      show()
      await user.dblClick(await confirmButton())
      await waitFor(() => expect(toastMock.success).toHaveBeenCalledTimes(1))
      expect(server.posted).toHaveLength(3)
    })

    it('counts a rule another tab created meanwhile as on', async () => {
      const user = userEvent.setup()
      show()
      const confirm = await confirmButton()
      server.rules.push({ id: 'elsewhere', type: 'backlog' } as never)
      await user.click(confirm)
      await waitFor(() => expect(toastMock.success).toHaveBeenCalled())
      expect(server.rules).toHaveLength(3)
      expect(trackEventMock).toHaveBeenLastCalledWith(
        'suggested_alerts_enabled',
        expect.objectContaining({ alert_rule_count: 2, success: true })
      )
    })

    it('shows what was created after a partial failure and retries only the rest', async () => {
      const user = userEvent.setup()
      server.respond = (body) =>
        body.type === 'workers_missing' ? json({ error: 'Database is busy' }, 503) : undefined
      show()
      await user.click(await confirmButton())

      await waitFor(() =>
        expect(screen.getByRole('status')).toHaveTextContent('2 of 3 alerts are on')
      )
      expect(screen.getAllByText('is on')).toHaveLength(2)
      expect(screen.getByText('Not turned on: Database is busy')).toBeInTheDocument()
      expect(toastMock.success).not.toHaveBeenCalled()

      server.respond = undefined
      server.posted = []
      await user.click(screen.getByRole('button', { name: 'Try again' }))
      await waitFor(() =>
        expect(toastMock.success).toHaveBeenCalledWith('3 alerts are on', expect.anything())
      )
      expect(postedTypes()).toEqual(['workers_missing'])
    })
  })

  describe('on the queues page', () => {
    it('opens a dialog that cannot be closed while rules are being created', async () => {
      const user = userEvent.setup()
      let release = () => {}
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      server.respond = async () => {
        await gate
        return undefined
      }
      show({ placement: 'queues' })
      await user.click(await screen.findByRole('button', { name: 'Choose alerts' }))
      const dialog = await screen.findByRole('dialog', { name: 'Suggested alerts' })
      await user.click(await within(dialog).findByRole('button', { name: /^Turn on 3/ }))
      await user.keyboard('{Escape}')
      expect(screen.getByRole('dialog')).toBeInTheDocument()

      release()
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(screen.queryByRole('button', { name: 'Choose alerts' })).toBeNull()
      expect(server.posted).toHaveLength(3)
    })

    it('waits on the page after the dialog is closed without a choice', async () => {
      const user = userEvent.setup()
      show({ placement: 'queues' })
      await user.click(await screen.findByRole('button', { name: 'Choose alerts' }))
      await screen.findByRole('dialog')
      await user.keyboard('{Escape}')
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(screen.getByRole('button', { name: 'Choose alerts' })).toBeInTheDocument()
      expect(server.posted).toEqual([])
    })
  })

  it('reports what happened without names or addresses', async () => {
    const user = userEvent.setup()
    show()
    await user.click(await confirmButton())
    await waitFor(() => expect(toastMock.success).toHaveBeenCalled())
    expect(trackEventMock.mock.calls).toEqual([
      ['suggested_alerts_shown', { page: 'incidents' }],
      [
        'suggested_alerts_enabled',
        { page: 'incidents', success: true, alert_rule_count: 3, alert_channel: 'own_email' },
      ],
    ])
  })
})
