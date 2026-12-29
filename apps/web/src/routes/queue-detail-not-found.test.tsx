import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

const { routeState, navigateMock, trackEventMock } = vi.hoisted(() => ({
  routeState: {
    params: {
      orgSlug: 'acme',
      connectionId: 'conn-1',
      queueName: 'emails',
    },
    search: {
      section: 'jobs' as const,
      tab: 'jobs' as const,
      status: '',
      jobId: '',
      hideScheduled: 0 as const,
      page: 1,
    },
  },
  navigateMock: vi.fn(),
  trackEventMock: vi.fn(),
}))

const topBar = vi.hoisted(() => ({
  config: null as { left: React.ReactNode; actions?: React.ReactNode } | null,
}))
const queueState = vi.hoisted(() => ({ error: null as Error | null }))

const access = vi.hoisted(() => ({ canOperate: true as boolean | undefined }))

vi.mock('@/components/connection-provider', () => ({ useConnection: () => access }))

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { children: React.ReactNode }) => <a href="/">{children}</a>,
  Outlet: () => null,
  createFileRoute: () => (options: unknown) => ({
    useParams: () => routeState.params,
    useSearch: () => routeState.search,
    options,
  }),
  useMatchRoute: () => () => false,
  useNavigate: () => navigateMock,
}))

vi.mock('@durabull/analytics/browser', () => ({
  trackEvent: trackEventMock,
}))

vi.mock('@durabull/analytics/events', () => ({
  AnalyticsEvents: {
    QUEUE_VIEWED: 'QUEUE_VIEWED',
    DIALOG_OPENED: 'dialog_opened',
  },
  AnalyticsProperties: { DIALOG_TYPE: 'dialog_type' },
  DialogType: { QUEUE_FLOW_CONTROLS: 'queue_flow_controls' },
}))

vi.mock('@/components/app-top-bar', () => ({
  useAppTopBar: (config: { left: React.ReactNode; actions?: React.ReactNode }) => {
    topBar.config = config
  },
}))

vi.mock('@/components/analytics/queue-history', () => ({
  QueueHistory: () => null,
}))

vi.mock('@/components/add-job-dialog', () => ({
  AddJobDialog: () => null,
}))

vi.mock('@/components/delete-queue-dialog', () => ({
  DeleteQueueDialog: () => null,
}))

vi.mock('@/components/purge-queue-dialog', () => ({
  PurgeQueueDialog: () => null,
}))

vi.mock('@/components/retry-queue-dialog', () => ({
  RetryQueueDialog: () => null,
}))

vi.mock('@/components/queue-flow-controls-dialog', () => ({
  QueueFlowControlsDialog: () => null,
}))

vi.mock('@/components/status-badge', () => ({
  StatusIndicator: ({ status }: { status: string }) => <span>{status}</span>,
}))

vi.mock('@/hooks/use-queues', () => ({
  useInvokeJobs: () => ({
    mutate: vi.fn(),
    isPending: false,
  }),
  useJobs: () => ({ data: undefined, isLoading: false, error: queueState.error }),
  usePauseQueue: () => ({
    mutate: vi.fn(),
    isPending: false,
  }),
  useQueue: () => ({ data: undefined, isLoading: false, error: queueState.error }),
  useQueueMetrics: () => ({ data: undefined, isLoading: false, refetch: vi.fn() }),
  useQueueScheduledJobs: () => ({ data: undefined }),
  useRemoveJobs: () => ({
    mutate: vi.fn(),
    isPending: false,
  }),
  useResumeQueue: () => ({
    mutate: vi.fn(),
    isPending: false,
  }),
  useRetryJobs: () => ({
    mutate: vi.fn(),
    isPending: false,
  }),
}))

import { ApiError } from '@/lib/api'
import { Route } from '@/routes/$orgSlug.c.$connectionId.queues.$queueName'

const Component = Route.options.component as () => React.ReactNode

describe('a queue page that cannot be shown', () => {
  it('says that the queue does not exist, and offers nothing to do with it', () => {
    const message = 'Queue "emails" does not exist on this connection.'
    queueState.error = new ApiError(message, 404, { code: 'queue_not_found', message })
    render(<Component />)

    expect(screen.getByText('Queue not found')).toBeInTheDocument()
    expect(screen.getByText(message)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Back to queues' })).toBeInTheDocument()
    expect(topBar.config?.actions).toBeUndefined()
  })

  it('does not call a queue missing when Redis cannot be reached', () => {
    queueState.error = new ApiError('Redis connection unavailable', 503, {})
    render(<Component />)

    expect(screen.queryByText('Queue not found')).not.toBeInTheDocument()
    expect(screen.getByText('Could not load this queue')).toBeInTheDocument()
  })
})
