import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ActivityPage } from '@/components/settings/activity-page'
import { type ActivityEntry, NO_ACTIVITY_FILTERS, toActivityQuery } from '@/hooks/use-activity'
import { setTestEntitlement } from '@/test/entitlement'

const mocks = vi.hoisted(() => ({
  team: { members: [{ userId: 'u1', role: 'owner' }] as unknown[] | undefined, isLoading: false },
  useActivity: vi.fn(),
  exportActivity: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock('sonner', () => ({ toast: { error: mocks.toastError } }))
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { children: React.ReactNode }) => <a href="/billing">{children}</a>,
  useParams: () => ({ orgSlug: 'acme' }),
}))
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ user: { id: 'u1' } }) }))
vi.mock('@/hooks/use-organization', () => ({
  useOrganizationMembers: () => ({ data: mocks.team.members, isLoading: mocks.team.isLoading }),
  useActiveOrganization: () => ({ data: { id: 'org1', slug: 'acme' } }),
}))
vi.mock('@/hooks/use-activity', async (original) => ({
  ...(await original<typeof import('@/hooks/use-activity')>()),
  useActivity: mocks.useActivity,
  useExportActivity: () => ({ mutate: mocks.exportActivity, isPending: false }),
}))

const entry = (values: Partial<ActivityEntry> = {}): ActivityEntry => ({
  id: 'e1',
  createdAt: '2026-11-20T10:00:00.000Z',
  source: 'app',
  sourceLabel: 'App',
  actorId: 'u1',
  actorName: 'Ada Lovelace',
  clientName: null,
  action: 'queue.purged',
  label: 'Purged queue',
  outcome: 'success',
  connectionId: 'c1',
  connectionName: 'Production',
  queueName: 'email',
  targetId: null,
  targetName: null,
  count: 1200,
  detail: { statuses: ['failed'] },
  ...values,
})

function activityState(entries: ActivityEntry[], values: Record<string, unknown> = {}) {
  return {
    data: {
      pages: [
        {
          entries,
          nextCursor: null,
          retentionDays: 90,
          routineEntriesPerHour: 200,
          frequentEntriesPerHour: 2_000,
          maxExportEntries: 10_000,
        },
      ],
    },
    error: null,
    isLoading: false,
    isFetching: false,
    isError: false,
    isFetchNextPageError: false,
    isFetchingNextPage: false,
    hasNextPage: false,
    refetch: vi.fn(),
    fetchNextPage: vi.fn(),
    ...values,
  }
}

describe('ActivityPage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.team.members = [{ userId: 'u1', role: 'owner' }]
    mocks.team.isLoading = false
    mocks.useActivity.mockReturnValue(activityState([entry()]))
  })

  it('says who did what, where and how much', () => {
    render(<ActivityPage />)
    const row = within(screen.getByTestId('activity-entry'))
    expect(row.getAllByText('Ada Lovelace')).toHaveLength(2)
    expect(row.getByText('Purged queue')).toBeInTheDocument()
    expect(row.getByText('Production')).toBeInTheDocument()
    expect(row.getByText('email')).toBeInTheDocument()
    expect(row.getByText(`${(1200).toLocaleString()} jobs`)).toBeInTheDocument()
    expect(row.getByText('status failed')).toBeInTheDocument()
    expect(screen.getByText(/kept for 90 days/)).toHaveTextContent(/older version of Durabull/)
  })

  it('names the AI client, Durabull itself, refusals and partial failures', () => {
    mocks.useActivity.mockReturnValue(
      activityState([
        entry({ id: '1', source: 'mcp', sourceLabel: 'MCP', clientName: 'Claude', count: null }),
        entry({ id: '2', source: 'system', sourceLabel: 'Durabull', actorName: null }),
        entry({ id: '3', outcome: 'refused', label: 'Tried to purge queue' }),
        entry({ id: '4', outcome: 'failed' }),
        entry({ id: '5', outcome: 'failed', count: null }),
        entry({ id: '6', source: 'slack', sourceLabel: 'Slack', actorName: null }),
        entry({ id: '7', action: 'activity.lost', outcome: 'failed', count: 8 }),
        entry({ id: '8', outcome: 'failed', count: 0, detail: { unfinished: 300 } }),
      ])
    )
    render(<ActivityPage />)
    const rows = screen.getAllByTestId('activity-entry')
    expect(rows[0]).toHaveTextContent('MCP · Claude')
    expect(rows[1]).toHaveTextContent('Durabull')
    expect(rows[2]).toHaveTextContent('Tried to purge queueRefused')
    expect(rows[3]).toHaveTextContent('Partly failed')
    expect(rows[4]).toHaveTextContent('Failed')
    expect(rows[5]).toHaveTextContent('Someone in Slack')
    expect(rows[6]).not.toHaveTextContent('Partly')
    expect(rows[7]).toHaveTextContent('300 not finished')
    expect(rows[7]).not.toHaveTextContent('300 failed')
  })

  it('shows names as text', () => {
    mocks.useActivity.mockReturnValue(
      activityState([entry({ queueName: '<img src=x onerror=alert(1)>' })])
    )
    const { container } = render(<ActivityPage />)
    expect(container.querySelector('img')).toBeNull()
    expect(screen.getByText('<img src=x onerror=alert(1)>')).toBeInTheDocument()
  })

  it('filters after a pause in typing, and clears again', async () => {
    const person = userEvent.setup()
    render(<ActivityPage />)
    await person.type(screen.getByLabelText('Person or AI client'), 'ada')
    await person.selectOptions(screen.getByLabelText('Action'), 'Queues')
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-11-01' } })
    await waitFor(() =>
      expect(mocks.useActivity).toHaveBeenLastCalledWith(
        { ...NO_ACTIVITY_FILTERS, person: 'ada', category: 'queue', from: '2026-11-01' },
        true
      )
    )
    const searches = mocks.useActivity.mock.calls.map(([filters]) => filters.person)
    expect(searches).not.toContain('a')
    await person.click(screen.getByRole('button', { name: 'Clear filters' }))
    expect(mocks.useActivity).toHaveBeenLastCalledWith(NO_ACTIVITY_FILTERS, true)
    expect(screen.getByLabelText('Person or AI client')).toHaveValue('')
  })

  it('includes both days of a period in the person’s time zone', () => {
    const query = toActivityQuery({ ...NO_ACTIVITY_FILTERS, from: '2026-10-24', to: '2026-10-25' })
    expect(query.from).toBe(new Date(2026, 9, 24).toISOString())
    expect(query.to).toBe(new Date(2026, 9, 26).toISOString())
    expect(toActivityQuery({ ...NO_ACTIVITY_FILTERS, from: '0002-01-01' }).from).toBeUndefined()
  })

  it('loads older entries and offers another try when that fails', async () => {
    const fetchNextPage = vi.fn()
    mocks.useActivity.mockReturnValue(
      activityState([entry()], { hasNextPage: true, isFetchNextPageError: true, fetchNextPage })
    )
    render(<ActivityPage />)
    expect(screen.getByRole('alert')).toHaveTextContent('Older entries could not be loaded')
    expect(screen.getByTestId('activity-entry')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Show older' }))
    expect(fetchNextPage).toHaveBeenCalled()
  })

  it('has a loading, an empty and an error state', async () => {
    mocks.useActivity.mockReturnValue({ ...activityState([]), data: undefined, isLoading: true })
    const { rerender } = render(<ActivityPage />)
    expect(screen.getByTestId('activity-loading')).toBeInTheDocument()

    mocks.useActivity.mockReturnValue(activityState([]))
    rerender(<ActivityPage />)
    expect(screen.getByText('Nothing recorded yet')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Export CSV' })).toBeDisabled()

    const refetch = vi.fn()
    mocks.useActivity.mockReturnValue({
      ...activityState([]),
      data: undefined,
      isError: true,
      error: new Error('Server is away'),
      refetch,
    })
    rerender(<ActivityPage />)
    expect(screen.getByText('Server is away')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(refetch).toHaveBeenCalled()
  })

  it('exports what the filters show and reports a failure', async () => {
    render(<ActivityPage />)
    await userEvent.click(screen.getByRole('button', { name: 'Export CSV' }))
    const [filters, { onError }] = mocks.exportActivity.mock.calls[0]
    expect(filters).toEqual(NO_ACTIVITY_FILTERS)
    onError(new Error('Too large'))
    expect(mocks.toastError).toHaveBeenCalledWith('Could not export the activity', {
      description: 'Too large',
    })
  })

  it('asks for nothing when the role or the plan does not allow it', () => {
    mocks.team.members = [{ userId: 'u1', role: 'member' }]
    const { unmount } = render(<ActivityPage />)
    expect(screen.getByText('Only owners and admins can see activity')).toBeInTheDocument()
    unmount()

    mocks.team.members = [{ userId: 'u1', role: 'admin' }]
    setTestEntitlement({ plan: 'team' })
    render(<ActivityPage />)
    expect(screen.getByTestId('feature-upgrade-note')).toHaveTextContent(
      'Activity log is part of the Business plan'
    )
    expect(screen.getByText(/already records activity/)).toBeInTheDocument()
    expect(mocks.useActivity).not.toHaveBeenCalled()
  })
})
