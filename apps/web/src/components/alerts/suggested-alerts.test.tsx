import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ComponentProps, ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SuggestedAlerts } from '@/components/alerts/suggested-alerts'
import { setSuggestedAlertsDismissed } from '@/lib/suggested-alerts'
import { setTestEntitlement } from '@/test/entitlement'

const { trackEventMock, toastMock, state } = vi.hoisted(() => ({
  trackEventMock: vi.fn(),
  toastMock: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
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
  hasSchedules: false as boolean | null,
  mostWaiting: 0 as number | null,
  problem: null as string | null,
  mostFailuresLastHour: 0 as number | null,
  failuresUnclear: false,
  canManage: undefined as boolean | undefined,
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
  if (path.endsWith('/alerts/suggestions'))
    return json({
      hasSchedules: server.hasSchedules,
      mostWaiting: server.mostWaiting,
      mostFailuresLastHour: server.mostFailuresLastHour,
      mostFailuresTenMinutes: 0,
      failuresEstimated: false,
      failuresUnclear: server.failuresUnclear,
      problem: server.problem,
    })
  if (path.endsWith('/alerts/destinations'))
    return json({ destinations: server.destinations, canManage: server.canManage })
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
  queryClient = newClient(),
  container?: HTMLElement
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
  const view = render(ui({}), container ? { container } : undefined)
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
  // Also held in memory, for browsers without storage.
  setSuggestedAlertsDismissed('conn-1', false)
  trackEventMock.mockReset()
  toastMock.success.mockReset()
  toastMock.warning.mockReset()
  Object.assign(server, {
    problem: null,
    mostFailuresLastHour: 0,
    failuresUnclear: false,
    rules: [],
    destinations: [],
    hasSchedules: false,
    mostWaiting: 0,
    canManage: undefined,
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
      /Any queue has .* failed jobs within .* bad deploy/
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
    expect(screen.getByText(/scheduled job in any queue has not started/)).toBeInTheDocument()
    expect(screen.getByText(/ended through a limit or end date are not/)).toBeInTheDocument()
  })

  it('says so when it is not known whether the connection has schedules', async () => {
    server.hasSchedules = null
    show()
    expect(await screen.findByText(/scheduled jobs could not be checked/)).toBeInTheDocument()
    expect(screen.queryByRole('checkbox', { name: /missed/i })).not.toBeInTheDocument()
  })

  it('sets the backlog above what the server measured, whatever lists are cached', async () => {
    const queryClient = newClient()
    // The sidebar's list: one of forty queues with 300 jobs each.
    queryClient.setQueryData(['queues', 'conn-1', { pageSize: 1 }], {
      queues: [{ jobCounts: { waiting: 300, prioritized: 0 } }],
      totalJobCounts: { waiting: 12_000, prioritized: 0 },
    })
    server.mostWaiting = 300
    const first = show({}, queryClient)
    await confirmButton()
    expect(screen.getByText(/^Any queue has had 1,000 or more/)).toBeInTheDocument()
    first.unmount()
    await settle()

    server.mostWaiting = 4000
    show({}, queryClient)
    expect(await screen.findByText(/^Any queue has had 8,000 or more/)).toBeInTheDocument()
  })

  it('does not select the failure rule when it is unclear how many failures are normal', async () => {
    const user = userEvent.setup()
    server.failuresUnclear = true
    show()
    await confirmButton(/^Turn on 2 alerts/)
    const failures = screen.getByRole('checkbox', { name: 'Failure spike' })
    expect(failures).not.toBeChecked()
    expect(screen.getByText(/how many are normal is not known/)).toBeInTheDocument()
    await user.click(failures)
    await user.click(await confirmButton(/^Turn on 3 alerts/))
    await waitFor(() => expect(server.posted).toHaveLength(3))
  })

  it('selects only rules without a limit when nothing could be measured', async () => {
    const user = userEvent.setup()
    server.mostWaiting = null
    server.mostFailuresLastHour = null
    show()
    await user.click(await confirmButton(/^Turn on 1 alert$/))
    await waitFor(() => expect(toastMock.success).toHaveBeenCalled())
    expect(postedTypes()).toEqual(['workers_missing'])
  })

  it('names a permission that Redis refused', async () => {
    server.problem = 'The Redis user is not allowed to run ZCOUNT.'
    show()
    expect(
      await screen.findByText(/Not everything could be checked.*ZCOUNT.*Cannot be checked/)
    ).toBeInTheDocument()
  })

  it('measures once while the choices are open', async () => {
    const { update } = show({ placement: 'rules' })
    await confirmButton()
    update({ className: 'changed' })
    window.dispatchEvent(new Event('visibilitychange'))
    window.dispatchEvent(new Event('focus'))
    window.dispatchEvent(new Event('online'))
    await settle()
    const asked = vi
      .mocked(fetch)
      .mock.calls.filter(([input]) => String(input).endsWith('/alerts/suggestions'))
    expect(asked).toHaveLength(1)
  })

  it('does not offer a backlog limit it cannot set, and says why', async () => {
    const user = userEvent.setup()
    server.mostWaiting = 6_000_000
    show()
    expect(await confirmButton()).toHaveTextContent('Turn on 2 alerts')
    const backlog = screen.getByRole('checkbox', { name: 'Growing backlog' })
    expect(backlog).not.toBeChecked()
    expect(backlog).toBeDisabled()
    expect(backlog).toHaveAccessibleDescription(/6,000,000/)
    await user.click(await confirmButton())
    await waitFor(() => expect(toastMock.success).toHaveBeenCalled())
    expect(postedTypes()).toEqual(['failure_threshold', 'workers_missing'])
  })

  describe('who is told', () => {
    const options = () =>
      within(screen.getByRole('combobox', { name: 'Send messages to' }))
        .getAllByRole('option')
        .map((option) => option.textContent)
    const chosen = () =>
      screen.getByRole<HTMLSelectElement>('combobox', { name: 'Send messages to' })
        .selectedOptions[0].textContent

    it('selects the saved destination most rules use, and names the type of each', async () => {
      const user = userEvent.setup()
      server.destinations = [
        destination(),
        destination({ id: 'dest-2', name: 'Bugs', type: 'linear', inUseByRuleCount: 4 }),
        destination({ id: 'dest-3', name: 'Off', enabled: false }),
      ]
      show()
      await confirmButton()
      expect(options()).toEqual([
        'Bugs (Linear)',
        'Ops channel (Slack)',
        'Email to me@example.com',
        'Nobody, only show them in Durabull',
      ])
      expect(chosen()).toBe('Bugs (Linear)')
      await user.selectOptions(screen.getByRole('combobox'), 'Ops channel (Slack)')
      await user.click(await confirmButton())
      await waitFor(() => expect(toastMock.success).toHaveBeenCalled())
      expect(JSON.stringify(server.posted[0].notificationChannels)).toContain('dest-1')
    })

    // Slack etc. page nobody. A webhook might, and so might a type this version does not know.
    describe.each([
      ['webhook', 'On call (Webhook)'],
      ['pagerduty', 'On call (PagerDuty)'],
      ['some_pager', 'On call (some_pager)'],
      ['constructor', 'On call (constructor)'],
    ])('with a destination of type %s that most rules use', (type, label) => {
      const onCall = () => destination({ id: 'dest-2', name: 'On call', type, inUseByRuleCount: 9 })

      it('selects another saved destination', async () => {
        server.destinations = [destination(), onCall()]
        show()
        await confirmButton()
        expect(options()).toContain(label)
        expect(chosen()).toBe('Ops channel (Slack)')
      })

      it('selects the own email when there is no other', async () => {
        server.destinations = [onCall()]
        show()
        await confirmButton()
        expect(chosen()).toBe('Email to me@example.com')
      })

      it('selects nobody without an own email, and uses it only when chosen', async () => {
        const user = userEvent.setup()
        state.config = { authless: false, email: { enabled: false } }
        server.destinations = [onCall()]
        show()
        await confirmButton()
        expect(chosen()).toBe('Nobody, only show them in Durabull')
        expect(screen.getByText(/Choose above who gets messages/)).toBeInTheDocument()
        await user.selectOptions(screen.getByRole('combobox'), label)
        await user.click(await confirmButton())
        await waitFor(() => expect(toastMock.success).toHaveBeenCalled())
        expect(JSON.stringify(server.posted[0].notificationChannels)).toContain('dest-2')
      })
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
      expect(screen.queryByRole('option', { name: /Hook/ })).toBeNull()
      expect(screen.queryByRole('option', { name: /Paused inbox/ })).toBeNull()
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

  it('sends members who may not add destinations to an admin', async () => {
    state.config = { authless: false, email: { enabled: false } }
    server.canManage = false
    show()
    await confirmButton()
    expect(screen.queryByRole('link', { name: 'Set up a destination' })).toBeNull()
    expect(screen.getByText(/Ask an organization owner or admin/)).toBeInTheDocument()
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

    it('can try again on a plan that is full now, because the rule may exist', async () => {
      const user = userEvent.setup()
      setTestEntitlement({ plan: 'free', usage: { 'alerts.enabled': 0 } })
      server.respond = (body) => {
        if (body.type !== 'workers_missing') return undefined
        // It is created, but the answer gets lost.
        server.rules.push({ ...body, id: 'lost' })
        setTestEntitlement({ plan: 'free', usage: { 'alerts.enabled': 3 } })
        return json({ error: 'Bad gateway' }, 502)
      }
      show()
      await user.click(await confirmButton())
      const retry = await screen.findByRole('button', { name: 'Try again' })
      server.respond = undefined
      await user.click(retry)
      await waitFor(() => expect(toastMock.success).toHaveBeenCalled())
      expect(server.rules.filter((rule) => rule.type === 'workers_missing')).toHaveLength(1)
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
      // Asked for early, so that the banner does not push the table down later.
      expect(vi.mocked(fetch).mock.calls.map(([input]) => String(input))).toEqual([
        expect.stringMatching(/alerts\/rules$/),
      ])
      update({ ready: true })
      await screen.findByRole('button', { name: 'Choose alerts' })
      update({ ready: false })
      expect(screen.getByRole('button', { name: 'Choose alerts' })).toBeInTheDocument()
    })

    it('comes with the queues on a first discovery, and opens when that is done', async () => {
      const user = userEvent.setup()
      const { update } = show({ placement: 'queues', ready: false, discovering: true })
      await settle()
      update({ ready: true })
      // In the same render as the table, so nothing moves.
      const choose = screen.getByRole('button', { name: 'Choose alerts' })
      expect(choose.closest('.order-last')).toBeNull()
      await user.click(choose)
      expect(screen.queryByRole('dialog')).toBeNull()
      // Not only in a tooltip, which a touch screen never shows.
      expect(toastMock.info).toHaveBeenCalledWith(expect.stringContaining('discovery is done'))

      update({ ready: true, discovering: false })
      await user.click(screen.getByRole('button', { name: 'Choose alerts' }))
      expect(await screen.findByRole('dialog')).toBeInTheDocument()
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
      const confirm = await confirmButton()
      expect(screen.getByText(/has no alert rules yet/)).toBeInTheDocument()
      await user.click(confirm)

      await waitFor(() =>
        expect(screen.getByRole('status')).toHaveTextContent('2 of 3 alerts are on')
      )
      expect(screen.getAllByText('is on')).toHaveLength(2)
      expect(screen.getByText('Not turned on: Database is busy')).toBeInTheDocument()
      await waitFor(() => expect(screen.queryByText(/has no alert rules yet/)).toBeNull())
      expect(screen.getByText(/Turn on the ones you want/)).toBeInTheDocument()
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

  describe('what the success message claims', () => {
    const lastDescription = () => {
      const [, options] = toastMock.success.mock.lastCall ?? []
      return String(options?.description)
    }

    it('names the recipient when every rule was created with it', async () => {
      const user = userEvent.setup()
      show()
      await user.click(await confirmButton())
      await waitFor(() => expect(toastMock.success).toHaveBeenCalled())
      expect(lastDescription()).toBe('Messages go to: Email to me@example.com.')
    })

    it('does not name it when another admin had created a rule', async () => {
      const user = userEvent.setup()
      show()
      const confirm = await confirmButton()
      server.rules.push({ id: 'elsewhere', type: 'backlog' } as never)
      await user.click(confirm)
      await waitFor(() => expect(toastMock.success).toHaveBeenCalled())
      expect(toastMock.success.mock.lastCall?.[0]).toBe('3 alerts are on')
      expect(lastDescription()).toMatch(/already existed/)
      expect(lastDescription()).not.toContain('me@example.com')
    })

    it('does not name it after a retry with another recipient', async () => {
      const user = userEvent.setup()
      server.destinations = [destination()]
      server.respond = (body) =>
        body.type === 'backlog' ? json({ error: 'Database is busy' }, 503) : undefined
      show()
      await user.click(await confirmButton())
      const retry = await screen.findByRole('button', { name: 'Try again' })
      server.respond = undefined
      await user.selectOptions(screen.getByRole('combobox'), 'Email to me@example.com')
      await user.click(retry)
      await waitFor(() => expect(toastMock.success).toHaveBeenCalled())
      expect(lastDescription()).toMatch(/do not all go to the same place/)
    })

    it.each([
      ['muted', { enabled: false }],
      ['snoozed', { mutedUntil: '2999-01-01T00:00:00.000Z' }],
      ['paused by your plan', { suspended: true }],
    ])('does not call an existing rule on that is %s', async (word, fields) => {
      const user = userEvent.setup()
      show()
      const confirm = await confirmButton()
      server.rules.push({ id: 'elsewhere', type: 'backlog', ...fields } as never)
      await user.click(confirm)
      await waitFor(() => expect(toastMock.success).toHaveBeenCalled())
      expect(toastMock.success.mock.lastCall?.[0]).toBe('2 alerts are on')
      expect(lastDescription()).toContain(`Growing backlog already existed and is ${word}`)
    })
  })

  describe('keyboard focus', () => {
    const inMain = (props: Parameters<typeof show>[0]) => {
      const main = document.body.appendChild(document.createElement('main'))
      show(props, newClient(), main)
      return main
    }
    afterEach(() => {
      for (const main of document.querySelectorAll('main')) main.remove()
    })

    it('returns to "Choose alerts" after Escape', async () => {
      const user = userEvent.setup()
      inMain({ placement: 'queues' })
      await user.click(await screen.findByRole('button', { name: 'Choose alerts' }))
      await screen.findByRole('dialog')
      await user.keyboard('{Escape}')
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Choose alerts' })).toHaveFocus()
      )
    })

    it.each([
      'queues',
      'incidents',
    ] as const)('moves to the page after "Not now" (%s)', async (placement) => {
      const user = userEvent.setup()
      const main = inMain({ placement })
      await user.click(await screen.findByRole('button', { name: 'Not now' }))
      await waitFor(() => expect(main).toHaveFocus())
    })

    it('moves to the page after "Not now" in the dialog', async () => {
      const user = userEvent.setup()
      const main = inMain({ placement: 'queues' })
      await user.click(await screen.findByRole('button', { name: 'Choose alerts' }))
      const dialog = await screen.findByRole('dialog')
      await user.click(await within(dialog).findByRole('button', { name: 'Not now' }))
      await settle()
      expect(main).toHaveFocus()
    })

    it('moves between "Not now" and "Show suggested alerts" on the rules page', async () => {
      const user = userEvent.setup()
      inMain({ placement: 'rules' })
      await user.click(await screen.findByRole('button', { name: 'Not now' }))
      const showAgain = await screen.findByRole('button', { name: 'Show suggested alerts' })
      await waitFor(() => expect(showAgain).toHaveFocus())
      await user.click(showAgain)
      await waitFor(() =>
        expect(screen.getByRole('region', { name: 'Suggested alerts' })).toHaveFocus()
      )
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
