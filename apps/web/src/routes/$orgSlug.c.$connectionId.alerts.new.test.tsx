import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { CreateAlertRuleRoute } from '@/routes/$orgSlug.c.$connectionId.alerts.new'

const {
  navigateMock,
  toastSuccessMock,
  createRuleMutateAsyncMock,
  builderPropsSpy,
  routeState,
  saveInputsState,
} = vi.hoisted(() => ({
  navigateMock: vi.fn(),
  toastSuccessMock: vi.fn(),
  createRuleMutateAsyncMock: vi.fn(),
  builderPropsSpy: vi.fn(),
  routeState: {
    params: {
      orgSlug: 'acme',
      connectionId: 'conn-1',
    },
  },
  saveInputsState: {
    current: [
      {
        name: 'Email failures',
        type: 'failure_threshold' as const,
        queueFilterMode: 'include' as const,
        filterQueueNames: ['email-send'],
        config: { count: 5, windowMinutes: 5 },
        notificationChannels: [],
        cooldownMinutes: 30,
        enabled: true,
      },
      {
        name: 'Invoice failures',
        type: 'failure_threshold' as const,
        queueFilterMode: 'include' as const,
        filterQueueNames: ['invoice-send'],
        config: { count: 5, windowMinutes: 5 },
        notificationChannels: [],
        cooldownMinutes: 30,
        enabled: true,
      },
    ],
  },
}))

const access = vi.hoisted(() => ({
  canOperate: true as boolean | undefined,
  error: null as Error | null,
}))

vi.mock('@tanstack/react-query', () => ({ useQueryClient: () => ({ resetQueries: vi.fn() }) }))

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { children: React.ReactNode }) => <a href="/">{children}</a>,
  createFileRoute: () => (config: Record<string, unknown>) => ({
    ...config,
    useParams: () => routeState.params,
    useSearch: () => ({}),
  }),
  useNavigate: () => navigateMock,
}))

vi.mock('@tanstack/zod-adapter', () => ({
  zodValidator: (schema: unknown) => schema,
}))

vi.mock('@/components/alerts/alert-rule-builder-v2', () => ({
  AlertRuleBuilderSkeleton: () => <div>builder-skeleton</div>,
  AlertRuleBuilder: (props: Record<string, unknown>) => {
    builderPropsSpy(props)

    return (
      <div>
        <div>builder-mode:{String(props.mode)}</div>
        <div>builder-queues:{(props.availableQueues as string[]).join(',')}</div>
        <button
          type="button"
          onClick={() =>
            void (props.onSave as (inputs: unknown[]) => Promise<void>)(saveInputsState.current)
          }
        >
          Save from builder
        </button>
      </div>
    )
  },
}))

vi.mock('@/components/connection-provider', () => ({
  connectionsQueryKey: ['connections'],
  useConnection: () => ({
    ...access,
    currentConnection: {
      id: 'conn-1',
      name: 'Primary Redis',
    },
  }),
}))

vi.mock('@/hooks/use-queues', () => ({
  useQueues: () => ({
    data: {
      queues: [{ name: 'email-send' }, { name: 'invoice-send' }],
    },
  }),
}))

vi.mock('@/hooks/use-alerts', () => ({
  useCreateAlertRule: () => ({
    mutateAsync: createRuleMutateAsyncMock,
    isPending: false,
  }),
  useLinearIntegration: () => ({
    data: {
      integration: {
        validationStatus: 'valid',
      },
    },
  }),
  useConnectionAlertRules: () => ({
    isLoading: false,
    data: { rules: [] },
  }),
}))

vi.mock('sonner', () => ({
  toast: {
    success: toastSuccessMock,
  },
}))

describe('CreateAlertRuleRoute', () => {
  beforeEach(() => {
    navigateMock.mockReset()
    toastSuccessMock.mockReset()
    createRuleMutateAsyncMock.mockReset().mockResolvedValue(undefined)
    builderPropsSpy.mockReset()
  })

  it('explains the role instead of opening a form a viewer could not save', () => {
    access.canOperate = false
    try {
      render(<CreateAlertRuleRoute />)
      expect(screen.getByText(/Your role is Viewer/)).toBeInTheDocument()
      expect(screen.queryByText('builder-mode:create')).not.toBeInTheDocument()
    } finally {
      access.canOperate = true
    }
  })

  it('opens no form while the role is unknown, and offers a retry when it failed', () => {
    access.canOperate = undefined
    try {
      const { rerender } = render(<CreateAlertRuleRoute />)
      expect(screen.getByText('builder-skeleton')).toBeInTheDocument()
      access.error = new Error('Boom')
      rerender(<CreateAlertRuleRoute key="failed" />)
      expect(screen.getByText('Boom')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()
      expect(screen.queryByText('builder-mode:create')).not.toBeInTheDocument()
    } finally {
      access.canOperate = true
      access.error = null
    }
  })

  it('wires builder saves into create mutations, toast copy, and navigation', async () => {
    const user = userEvent.setup()

    render(<CreateAlertRuleRoute />)

    expect(screen.getByText('builder-mode:create')).toBeInTheDocument()
    expect(screen.getByText('builder-queues:email-send,invoice-send')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Save from builder' }))

    await waitFor(() => expect(createRuleMutateAsyncMock).toHaveBeenCalledTimes(2))
    expect(createRuleMutateAsyncMock).toHaveBeenNthCalledWith(1, saveInputsState.current[0])
    expect(createRuleMutateAsyncMock).toHaveBeenNthCalledWith(2, saveInputsState.current[1])
    expect(toastSuccessMock).toHaveBeenCalledWith('Alert rules created', {
      description: '2 queue-scoped alert rules were created from this builder.',
    })
    expect(navigateMock).toHaveBeenCalledWith({
      to: '/$orgSlug/c/$connectionId/alerts/rules',
      params: { orgSlug: 'acme', connectionId: 'conn-1' },
    })
  })
})
