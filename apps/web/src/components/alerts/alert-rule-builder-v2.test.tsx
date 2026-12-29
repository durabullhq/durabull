import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ComponentProps, ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AlertRuleBuilder } from '@/components/alerts/alert-rule-builder-v2'
import type { EditableAlertRule } from '@/hooks/use-alerts'

const { toastSuccessMock, toastWarningMock, toastErrorMock, useAlertDestinationsMock } = vi.hoisted(
  () => ({
    toastSuccessMock: vi.fn(),
    toastWarningMock: vi.fn(),
    toastErrorMock: vi.fn(),
    useAlertDestinationsMock: vi.fn(),
  })
)

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    children,
    to,
    params: _params,
    search: _search,
    ...props
  }: {
    children?: ReactNode
    to?: string
  } & Record<string, unknown>) => (
    <a href={String(to ?? '#')} {...props}>
      {children}
    </a>
  ),
}))

const mode = vi.hoisted(() => ({ isLiveDemo: false }))
vi.mock('@/hooks/use-app-mode', () => ({ useAppMode: () => mode }))
vi.mock('@/components/app-top-bar', () => ({
  useAppTopBar: vi.fn(),
}))

vi.mock('sonner', () => ({
  toast: {
    success: toastSuccessMock,
    warning: toastWarningMock,
    error: toastErrorMock,
  },
}))

vi.mock('@/hooks/use-alerts', () => ({
  useTestWebhook: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useAlertDestinations: useAlertDestinationsMock,
  useLinearMetadata: () => ({ data: undefined, isLoading: false }),
}))

function createRule(overrides: Partial<EditableAlertRule> = {}): EditableAlertRule {
  return {
    id: 'rule-1',
    organizationId: 'org-1',
    connectionId: 'conn-1',
    queueName: null,
    queueFilterMode: 'include',
    filterQueueNames: ['email-send'],
    name: 'Delivery failures',
    type: 'failure_threshold',
    config: { count: 5, windowMinutes: 5 },
    enabled: true,
    notificationChannels: [{ type: 'email', target: 'ops@example.com' }],
    cooldownMinutes: 30,
    mutedUntil: null,
    state: 'active',
    ...overrides,
  }
}

function renderBuilder(props: Partial<ComponentProps<typeof AlertRuleBuilder>> = {}) {
  return render(
    <AlertRuleBuilder
      mode="create"
      orgSlug="acme"
      connectionId="conn-1"
      connectionName="Primary Redis"
      availableQueues={['email-send', 'invoice-send']}
      onSave={vi.fn().mockResolvedValue(undefined)}
      {...props}
    />
  )
}

describe('AlertRuleBuilder', () => {
  beforeEach(() => {
    useAlertDestinationsMock.mockReturnValue({
      data: { destinations: [] },
      isLoading: false,
    })
  })

  it('shows the template picker in create mode and collapses it after a choice', async () => {
    const user = userEvent.setup()

    renderBuilder()

    expect(screen.getByText('Start from a template')).toBeInTheDocument()

    await user.click(screen.getByTestId('rule-template-failure-spike'))

    expect(screen.queryByText('Start from a template')).not.toBeInTheDocument()
    expect(screen.getByText(/Started from:/)).toBeInTheDocument()
    expect(screen.getByText('Failure spike')).toBeInTheDocument()
    expect(screen.getByTestId('sentence-token-condition')).toHaveTextContent(
      '≥ 25 new failures within 5 min'
    )
    expect(screen.getByTestId('sentence-token-queues')).toHaveTextContent('any queue')
  })

  it('says in the live demo that nothing is sent', () => {
    mode.isLiveDemo = true
    try {
      renderBuilder({ mode: 'edit', rule: createRule() })
      expect(screen.getByText(/This is a demo: nothing is sent/)).toBeInTheDocument()
    } finally {
      mode.isLiveDemo = false
    }
  })

  it('shows a rule without letting it be changed in read-only mode', () => {
    renderBuilder({ mode: 'edit', rule: createRule(), readOnly: true })
    expect(screen.getByText('Your role can view this rule but not change it.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Save changes' })).not.toBeInTheDocument()
    for (const input of screen.getAllByRole('textbox')) expect(input).toBeDisabled()
    expect(screen.getByTestId('alert-rule-advanced-trigger')).toHaveAttribute('data-state', 'open')
  })

  it('says what the rules need that can stay silent for good', async () => {
    const user = userEvent.setup()
    renderBuilder({ initialTemplateKey: undefined })
    await user.click(screen.getByTestId('alert-rule-type-workers_missing'))
    expect(screen.getByText('CLIENT LIST').closest('p')).toHaveTextContent(
      /INFO.*at most 2,000 clients.*run a live test after saving.*Backlog rule/
    )
    await user.click(screen.getByTestId('alert-rule-type-schedule_missed'))
    expect(screen.getByText(/BullMQ before 5\.45/)).toBeInTheDocument()
  })

  it('builds a workers rule that also fires without waiting jobs', async () => {
    const user = userEvent.setup()
    const onSave = vi.fn().mockResolvedValue(undefined)
    renderBuilder({ initialTemplateKey: 'workers-gone', onSave })

    const condition = screen.getByTestId('sentence-token-condition')
    expect(condition).toHaveTextContent('no workers for 5 min while jobs wait')
    await user.click(screen.getByRole('button', { name: 'Always' }))
    expect(screen.getByRole('button', { name: 'Always' })).toHaveAttribute('aria-pressed', 'true')
    const minimum = screen.getByLabelText('Expected workers')
    await user.clear(minimum)
    await user.type(minimum, '2')
    expect(condition).toHaveTextContent('fewer than 2 workers for 5 min')

    await user.type(screen.getByTestId('alert-rule-name-input'), 'Workers')
    await user.click(screen.getByRole('button', { name: 'Create rule' }))
    await waitFor(() =>
      expect(onSave).toHaveBeenCalledWith([
        expect.objectContaining({
          type: 'workers_missing',
          config: { minWorkers: 2, missingMinutes: 5, onlyWhenWaiting: false },
        }),
      ])
    )
  })

  it.each([
    ['backlog', ['Waiting jobs', 'For at least']],
    ['schedule_missed', ['Grace period']],
  ])('shows the fields of the %s rule', async (type, labels) => {
    const user = userEvent.setup()
    renderBuilder()
    await user.click(screen.getByTestId(`alert-rule-type-${type}`))
    for (const label of labels) expect(screen.getByLabelText(label)).toBeInTheDocument()
  })

  it('preselects a template via the search param and skips the picker', () => {
    renderBuilder({ initialTemplateKey: 'error-rate' })

    expect(screen.queryByText('Start from a template')).not.toBeInTheDocument()
    expect(screen.getByText(/Started from:/)).toBeInTheDocument()
    expect(screen.getByText('Elevated error rate')).toBeInTheDocument()
    expect(screen.getByTestId('sentence-token-condition')).toHaveTextContent(
      'failure rate ≥ 10% over 15 min (min 250 jobs)'
    )
  })

  it('builds a connection-scoped Redis health rule from the memory template', async () => {
    const user = userEvent.setup()
    const onSave = vi.fn().mockResolvedValue(undefined)

    renderBuilder({ initialTemplateKey: 'redis-memory', onSave })

    expect(screen.getByTestId('sentence-token-queues')).toHaveTextContent('Redis server')
    expect(screen.getByText(/One lightweight INFO sample covers memory/)).toBeInTheDocument()

    await user.selectOptions(screen.getByTestId('alert-redis-health-metric'), 'cpu_usage_percent')
    const threshold = screen.getByLabelText('Alert at or above')
    await user.clear(threshold)
    await user.type(threshold, '75')
    await user.type(screen.getByTestId('alert-rule-name-input'), 'Redis CPU pressure')
    await user.click(screen.getByRole('button', { name: 'Create rule' }))

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1))
    expect(onSave).toHaveBeenCalledWith([
      expect.objectContaining({
        name: 'Redis CPU pressure',
        type: 'redis_health',
        queueName: null,
        queueFilterMode: null,
        filterQueueNames: [],
        config: { metric: 'cpu_usage_percent', threshold: 75 },
      }),
    ])
  })

  it('updates the sentence live as condition fields change', async () => {
    const user = userEvent.setup()

    renderBuilder({ initialTemplateKey: 'failure-spike' })

    const countInput = screen.getByLabelText('New failures')
    await user.clear(countInput)
    await user.type(countInput, '50')

    expect(screen.getByTestId('sentence-token-condition')).toHaveTextContent(
      '≥ 50 new failures within 5 min'
    )
  })

  it('blocks save, shows inline errors, and marks the first errored field', async () => {
    const user = userEvent.setup()
    const onSave = vi.fn()

    const { container } = renderBuilder({ initialTemplateKey: 'failure-spike', onSave })

    await user.click(screen.getByRole('button', { name: 'Create rule' }))

    expect(onSave).not.toHaveBeenCalled()
    expect(screen.getByText('Rule name is required.')).toBeInTheDocument()
    expect(screen.getByTestId('alert-rule-form-error')).toHaveTextContent(
      'Fix the highlighted fields before saving.'
    )
    expect(container.querySelector('[data-field-error]')).not.toBeNull()
  })

  it('only shows validation errors for touched fields before submit', async () => {
    const user = userEvent.setup()

    renderBuilder({ initialTemplateKey: 'failure-spike' })

    expect(screen.queryByText('Rule name is required.')).not.toBeInTheDocument()

    const nameInput = screen.getByTestId('alert-rule-name-input')
    await user.click(nameInput)
    await user.tab()

    expect(screen.getByText('Rule name is required.')).toBeInTheDocument()
  })

  it('loads a duplicate-from rule as a copy and skips the picker', () => {
    renderBuilder({ duplicateFrom: createRule() })

    expect(screen.queryByText('Start from a template')).not.toBeInTheDocument()
    expect(screen.getByText(/Started from:/)).toBeInTheDocument()
    expect(screen.getByTestId('alert-rule-name-input')).toHaveValue('Delivery failures (copy)')
    expect(screen.getByTestId('sentence-token-queues')).toHaveTextContent('email-send')
  })

  it('serializes and saves an edited rule', async () => {
    const user = userEvent.setup()
    const onSave = vi.fn().mockResolvedValue(undefined)

    renderBuilder({ mode: 'edit', rule: createRule(), onSave })

    const nameInput = screen.getByTestId('alert-rule-name-input')
    await user.clear(nameInput)
    await user.type(nameInput, 'Renamed delivery failures')
    await user.click(screen.getByRole('button', { name: 'Save changes' }))

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1))
    expect(onSave).toHaveBeenCalledWith([
      {
        name: 'Renamed delivery failures',
        type: 'failure_threshold',
        queueName: null,
        queueFilterMode: 'include',
        filterQueueNames: ['email-send'],
        enabled: true,
        cooldownMinutes: 30,
        notificationChannels: [{ type: 'email', target: 'ops@example.com' }],
        config: {
          count: 5,
          windowMinutes: 5,
        },
      },
    ])
  })

  it('routes to saved destinations via the multi-select and serializes destination channels', async () => {
    const user = userEvent.setup()
    const onSave = vi.fn().mockResolvedValue(undefined)
    useAlertDestinationsMock.mockReturnValue({
      data: {
        destinations: [
          {
            id: 'dest-1',
            organizationId: 'org-1',
            name: 'On-call pipeline',
            type: 'webhook',
            url: 'https://example.com/hook',
            config: {},
            enabled: true,
            secretConfigured: false,
            inUseByRuleCount: 0,
          },
        ],
      },
      isLoading: false,
    })

    renderBuilder({ mode: 'edit', rule: createRule(), onSave })

    await user.click(screen.getByTestId('destination-multi-select-trigger'))
    await user.click(screen.getByRole('button', { name: 'On-call pipeline' }))

    expect(screen.getByTestId('sentence-token-routes')).toHaveTextContent('On-call pipeline')

    await user.click(screen.getByRole('button', { name: 'Save changes' }))

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1))
    expect(onSave.mock.calls[0][0][0].notificationChannels).toEqual([
      { type: 'email', target: 'ops@example.com' },
      { type: 'destination', destinationId: 'dest-1' },
    ])
  })

  it('renders legacy saved-webhook channels as read-only chips and serializes them unchanged', async () => {
    const user = userEvent.setup()
    const onSave = vi.fn().mockResolvedValue(undefined)
    useAlertDestinationsMock.mockReturnValue({
      data: {
        destinations: [
          {
            id: 'dest-legacy',
            organizationId: 'org-1',
            name: 'Legacy hook',
            type: 'webhook',
            url: 'https://example.com/legacy',
            config: {},
            enabled: true,
            secretConfigured: false,
            inUseByRuleCount: 1,
          },
        ],
      },
      isLoading: false,
    })

    renderBuilder({
      mode: 'edit',
      rule: createRule({
        notificationChannels: [{ type: 'webhook', destinationId: 'dest-legacy' }],
      }),
      onSave,
    })

    expect(screen.getByText('Legacy hook')).toBeInTheDocument()
    expect(screen.getByText(/Legacy saved webhook/)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Save changes' }))

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1))
    expect(onSave.mock.calls[0][0][0].notificationChannels).toEqual([
      { type: 'webhook', destinationId: 'dest-legacy' },
    ])
  })

  it('offers a duplicate link in edit mode', () => {
    renderBuilder({ mode: 'edit', rule: createRule() })

    expect(screen.getByRole('link', { name: /Duplicate/ })).toBeInTheDocument()
  })

  it('runs a live test in edit mode and surfaces the result', async () => {
    const user = userEvent.setup()
    const onTest = vi.fn().mockResolvedValue({
      evaluation: {
        triggered: true,
        summary: 'Rule would fire for email-send',
        context: { delta: 12 },
      },
      snapshot: {
        queueName: 'email-send',
        connectionName: 'Primary Redis',
        jobCounts: { failed: 12, waiting: 1, active: 0, completed: 80 },
        failedMetrics: { count: 12, dataPoints: [7, 5] },
        completedMetrics: { count: 80, dataPoints: [40, 40] },
      },
    })

    renderBuilder({ mode: 'edit', rule: createRule(), onTest })

    await user.click(screen.getByRole('button', { name: 'Run live test' }))

    await waitFor(() => expect(onTest).toHaveBeenCalledTimes(1))
    expect(toastSuccessMock).toHaveBeenCalledWith('Rule would fire right now', {
      description: 'Rule would fire for email-send',
    })
    expect(screen.getByText('Latest live test')).toBeInTheDocument()
    expect(screen.getByText('Rule would fire for email-send')).toBeInTheDocument()
  })

  it('labels an unavailable live metric without presenting it as resolved', async () => {
    const user = userEvent.setup()
    const onTest = vi.fn().mockResolvedValue({
      evaluation: {
        triggered: false,
        available: false,
        summary: '',
        context: { metricUnavailable: true },
      },
      snapshot: {
        kind: 'redis_health',
        connectionName: 'Primary Redis',
        capturedAt: '2026-09-02T18:00:00.000Z',
        memoryCapacitySource: 'unknown',
        metrics: {},
      },
    })

    renderBuilder({
      mode: 'edit',
      rule: createRule({
        type: 'redis_health',
        config: { metric: 'cpu_usage_percent', threshold: 80 },
      }),
      onTest,
    })

    await user.click(screen.getByRole('button', { name: 'Run live test' }))

    await waitFor(() => expect(onTest).toHaveBeenCalledTimes(1))
    expect(toastWarningMock).toHaveBeenCalledWith('Metric is not available yet', {
      description: 'Redis needs another valid INFO sample before this rule can be evaluated.',
    })
    expect(screen.getByText('Unavailable')).toBeInTheDocument()
    expect(screen.queryByText('resolved')).not.toBeInTheDocument()
  })

  it('says why a queue rule cannot be decided yet', async () => {
    const user = userEvent.setup()
    const summary = 'Durabull has not watched this queue for the whole window yet.'
    const onTest = vi.fn().mockResolvedValue({
      evaluation: { triggered: false, available: false, summary, context: {} },
      snapshot: { queueName: 'email-send', connectionName: 'Primary Redis' },
    })
    renderBuilder({ mode: 'edit', rule: createRule(), onTest })

    await user.click(screen.getByRole('button', { name: 'Run live test' }))

    await waitFor(() =>
      expect(toastWarningMock).toHaveBeenCalledWith('Not enough data yet', { description: summary })
    )
    expect(screen.getByText(summary)).toBeInTheDocument()
    expect(screen.getByText('Unavailable')).toBeInTheDocument()
  })

  it.each([
    ['queue_stalled', { stalledMinutes: 5 }, 'This queue needs events or metrics'],
    ['workers_missing', { missingMinutes: 5 }, 'This rule cannot check this queue'],
    ['backlog', { minWaiting: 5, backlogMinutes: 5 }, 'This rule cannot check this queue'],
    ['schedule_missed', { graceMinutes: 5 }, 'This rule cannot check this queue'],
  ] as const)('does not suggest to wait if %s needs another setup', async (type, config, title) => {
    const user = userEvent.setup()
    const summary = 'What has to be changed.'
    const onTest = vi.fn().mockResolvedValue({
      evaluation: { triggered: false, available: false, needsSetup: true, summary, context: {} },
      snapshot: { queueName: 'email-send', connectionName: 'Primary Redis' },
    })
    renderBuilder({ mode: 'edit', rule: { ...createRule(), type, config }, onTest })

    await user.click(screen.getByRole('button', { name: 'Run live test' }))

    await waitFor(() =>
      expect(toastWarningMock).toHaveBeenCalledWith(title, { description: summary })
    )
  })
})
