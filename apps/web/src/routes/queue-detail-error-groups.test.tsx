import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { search, navigateMock, useJobs, access, idle } = vi.hoisted(() => ({
  search: { current: {} as Record<string, unknown> },
  navigateMock: vi.fn(),
  useJobs: vi.fn((..._args: unknown[]) => ({
    data: { pages: [{ jobs: [], total: 0 }] },
    isLoading: false,
  })),
  access: { canManage: false, canOperate: true },
  idle: () => ({ mutate: vi.fn(), isPending: false }),
}))

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { children: React.ReactNode }) => <a href="/">{children}</a>,
  Outlet: () => null,
  createFileRoute: () => (options: unknown) => ({
    useParams: () => ({ orgSlug: 'acme', connectionId: 'c', queueName: 'emails' }),
    useSearch: () => search.current,
    options,
  }),
  useMatchRoute: () => () => false,
  useNavigate: () => navigateMock,
}))
vi.mock('@durabull/analytics/browser', () => ({ trackEvent: vi.fn() }))
vi.mock('@/components/connection-provider', () => ({ useConnection: () => access }))
vi.mock('@/components/app-top-bar', () => ({ useAppTopBar: () => {} }))
vi.mock('@/components/add-job-dialog', () => ({ AddJobDialog: () => null }))
vi.mock('@/components/delete-queue-dialog', () => ({ DeleteQueueDialog: () => null }))
vi.mock('@/components/purge-queue-dialog', () => ({ PurgeQueueDialog: () => null }))
vi.mock('@/components/retry-queue-dialog', () => ({ RetryQueueDialog: () => null }))
vi.mock('@/components/queue-flow-controls-dialog', () => ({ QueueFlowControlsDialog: () => null }))
vi.mock('@/components/failed-job-groups', () => ({
  FailedJobGroups: ({ queueName }: { queueName: string }) => <div>Groups of {queueName}</div>,
}))
vi.mock('@/hooks/use-queues', () => ({
  useInvokeJobs: idle,
  useRemoveJobs: idle,
  useRetryJobs: idle,
  usePauseQueue: idle,
  useResumeQueue: idle,
  useJobs,
  useQueue: () => ({ data: undefined, isLoading: true, error: null }),
  useQueueMetrics: () => ({ data: undefined, refetch: vi.fn() }),
  useQueueScheduledJobs: () => ({ data: undefined }),
}))

import { Route } from '@/routes/$orgSlug.c.$connectionId.queues.$queueName'

const Page = Route.options.component as () => React.ReactNode
const base = { section: 'jobs', tab: 'jobs', status: 'failed', view: 'list', jobId: '', page: 1 }

describe('queue detail by error', () => {
  beforeEach(() => {
    navigateMock.mockReset()
    search.current = base
  })

  it('offers the view for failed jobs only', () => {
    const { rerender } = render(<Page />)
    expect(screen.getByRole('button', { name: 'List' })).toHaveAttribute('aria-pressed', 'true')
    expect(useJobs).toHaveBeenLastCalledWith('emails', expect.anything(), { enabled: true })
    expect(screen.queryByText('Groups of emails')).not.toBeInTheDocument()

    search.current = { ...base, status: 'completed', view: 'errors' }
    rerender(<Page />)
    expect(screen.queryByRole('button', { name: 'By error' })).not.toBeInTheDocument()
    expect(screen.queryByText('Groups of emails')).not.toBeInTheDocument()
  })

  it('switches through the URL and drops the search, which does not apply to groups', async () => {
    search.current = { ...base, name: 'send' }
    render(<Page />)
    await userEvent.click(screen.getByRole('button', { name: 'By error' }))
    expect(navigateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        search: expect.objectContaining({ status: 'failed', view: 'errors', name: '' }),
      })
    )
  })

  it('shows the groups instead of the list and its search', () => {
    search.current = { ...base, view: 'errors' }
    render(<Page />)
    expect(screen.getByText('Groups of emails')).toBeInTheDocument()
    expect(screen.queryByRole('search')).not.toBeInTheDocument()
    expect(useJobs).toHaveBeenLastCalledWith('emails', expect.anything(), { enabled: false })
  })
})
