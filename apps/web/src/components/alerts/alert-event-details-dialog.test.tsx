import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AlertEventDetailsDialog } from '@/components/alerts/alert-event-details-dialog'
import { formatAlertDate } from '@/components/alerts/alert-primitives'
import type { AlertDeliveryRecord, AlertEventRecord } from '@/hooks/use-alerts'

const { mutateAsync, retryState, toastSuccess, toastError } = vi.hoisted(() => ({
  mutateAsync: vi.fn(async () => ({})),
  retryState: {
    mutateAsync: undefined as unknown,
    isPending: false,
    variables: undefined as { deliveryId: string } | undefined,
  },
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock('@/hooks/use-alerts', () => ({
  useRetryAlertDelivery: () => retryState,
}))

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    children,
    params,
    search,
    onClick,
  }: {
    children: ReactNode
    params: Record<string, string>
    search: Record<string, string>
    onClick: () => void
  }) => (
    <a
      href={`#/${params.orgSlug}/c/${params.connectionId}/alerts?${new URLSearchParams(search)}`}
      onClick={onClick}
    >
      {children}
    </a>
  ),
}))

vi.mock('sonner', () => ({
  toast: { success: toastSuccess, error: toastError },
}))

function createDelivery(overrides: Partial<AlertDeliveryRecord> = {}): AlertDeliveryRecord {
  return {
    id: 'delivery-1',
    channelType: 'linear',
    status: 'failed',
    target: 'org-default:INTAKE',
    attemptCount: 2,
    externalIdentifier: null,
    externalUrl: null,
    lastError: 'Linear team is required before alert delivery can create issues.',
    providerMetadata: {},
    ...overrides,
  }
}

function createEvent(overrides: Partial<AlertEventRecord> = {}): AlertEventRecord {
  return {
    id: 'event-1',
    alertRuleId: 'rule-1',
    organizationId: 'org-1',
    connectionId: 'conn-1',
    queueName: 'email-send',
    type: 'job_failed',
    status: 'firing',
    summary: 'Linear delivery failed',
    context: { jobId: 'job-1', failedReason: 'boom' },
    firedAt: '2026-03-24T10:00:00.000Z',
    resolvedAt: null,
    notificationSentAt: null,
    acknowledgedAt: null,
    acknowledgedBy: null,
    acknowledgedByName: null,
    deliveries: [createDelivery()],
    ...overrides,
  }
}

function renderDialog(
  event: AlertEventRecord,
  { onOpenChange = () => {}, canRetryDelivery = true } = {}
) {
  return render(
    <AlertEventDetailsDialog
      orgSlug="acme"
      event={event}
      open
      onOpenChange={onOpenChange}
      canRetryDelivery={canRetryDelivery}
    />
  )
}

describe('AlertEventDetailsDialog', () => {
  beforeEach(() => {
    retryState.mutateAsync = mutateAsync
    retryState.isPending = false
    retryState.variables = undefined
    mutateAsync.mockClear()
    toastSuccess.mockClear()
    toastError.mockClear()
  })

  it('renders delivery status, attempt count, humanized context, and the error log', () => {
    renderDialog(createEvent())

    expect(screen.getByText('Linear')).toBeInTheDocument()
    expect(screen.getByText('failed')).toBeInTheDocument()
    expect(screen.getByText('2 attempts')).toBeInTheDocument()
    expect(screen.getByText('Job Id')).toBeInTheDocument()
    expect(screen.getByText('Failed Reason')).toBeInTheDocument()
    expect(
      screen.getByText('Linear team is required before alert delivery can create issues.')
    ).toBeInTheDocument()
  })

  it('shows the failure without a retry to people who may not send it', () => {
    renderDialog(createEvent(), { canRetryDelivery: false })
    expect(screen.getByText('failed')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /retry/i })).not.toBeInTheDocument()
  })

  it('lists missed schedules for people, and says how many more there are', () => {
    const dueAt = '2026-03-24T09:18:37.152Z'
    renderDialog(
      createEvent({
        type: 'schedule_missed',
        context: {
          graceMinutes: 10,
          paused: false,
          missedSchedules: 12,
          schedulerId: 'nightly-report',
          dueAt,
          schedules: [
            { id: 'nightly-report', dueAt, state: 'waiting' },
            { id: 'cleanup', dueAt, state: 'stopped' },
          ],
        },
      })
    )

    const context = screen.getByText('Missed schedules').closest('dl')
    const due = formatAlertDate(dueAt)
    const items = within(context as HTMLElement).getAllByRole('listitem')
    expect(items.map((item) => item.textContent)).toEqual([
      `nightly-reportDue ${due} · not started`,
      `cleanupDue ${due} · no next run planned`,
      'and 10 more',
    ])
    expect(context).not.toHaveTextContent(/[{}[\]]|152Z|Grace|Paused|Scheduler Id/)
  })

  it('never lists more than a few schedules', () => {
    const schedules = Array.from({ length: 40 }, (_, index) => ({ id: `s${index}`, dueAt: null }))
    renderDialog(createEvent({ type: 'schedule_missed', context: { schedules }, deliveries: [] }))

    expect(screen.getAllByRole('listitem')).toHaveLength(6)
    expect(screen.getByText('and 35 more')).toBeInTheDocument()
  })

  it.each([
    [
      'workers_missing',
      { workers: 0, waiting: 128, minWorkers: 1, missingMinutes: 5, onlyWhenWaiting: true },
      'Connected workers0Waiting jobs128Duration7 min',
    ],
    [
      'backlog',
      { waiting: 1200, minWaiting: 1000, backlogMinutes: 5 },
      'Waiting jobs1200Duration7 min',
    ],
  ] as const)('shows what was measured for %s, not the settings of the rule', (type, context, text) => {
    renderDialog(createEvent({ type, context: { ...context, minutes: 7 } }))

    expect(screen.getByText('Waiting jobs').closest('dl')?.textContent).toBe(text)
  })

  it('links to the incident that announced this one instead of showing its ID', async () => {
    const user = userEvent.setup()
    const onOpenChange = vi.fn()
    renderDialog(
      createEvent({
        context: { announcedWith: 'f3b1-raw-id', alsoFiredQueues: ['a', 'b'] },
        announcedWith: { connectionId: 'conn-1', queueName: 'email:receipts', ruleName: 'Stalled' },
        deliveries: [],
      }),
      { onOpenChange }
    )

    expect(screen.queryByText(/raw-id/)).not.toBeInTheDocument()
    expect(screen.getByText('a, b')).toBeInTheDocument()
    const link = screen.getByRole('link', { name: 'Stalled · email:receipts' })
    expect(link).toHaveAttribute('href', '#/acme/c/conn-1/alerts?status=all&queue=email%3Areceipts')
    await user.click(link)
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('says so if the incident that announced this one is gone', () => {
    const context = { announcedWith: 'f3b1-raw-id' }
    renderDialog(createEvent({ context, announcedWith: null, deliveries: [] }))

    expect(screen.getByText('An incident that no longer exists')).toBeInTheDocument()
    expect(screen.getByText(/another incident, which no longer exists/)).toBeInTheDocument()
    expect(screen.queryByText(/raw-id/)).not.toBeInTheDocument()
  })

  it('retries a failed delivery and surfaces a success toast', async () => {
    const user = userEvent.setup()
    renderDialog(createEvent())

    await user.click(screen.getByRole('button', { name: /retry/i }))

    expect(mutateAsync).toHaveBeenCalledWith({
      connectionId: 'conn-1',
      eventId: 'event-1',
      deliveryId: 'delivery-1',
    })
    expect(toastSuccess).toHaveBeenCalled()
  })

  it('does not offer retry for delivered channels', () => {
    renderDialog(
      createEvent({
        deliveries: [
          createDelivery({
            status: 'delivered',
            externalIdentifier: 'INT-12',
            externalUrl: 'https://linear.app/x/issue/INT-12',
            lastError: null,
          }),
        ],
      })
    )

    expect(screen.queryByRole('button', { name: /retry/i })).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: /INT-12/ })).toHaveAttribute(
      'href',
      'https://linear.app/x/issue/INT-12'
    )
  })

  it('links Slack deliveries to the posted message', () => {
    renderDialog(
      createEvent({
        deliveries: [
          createDelivery({
            channelType: 'slack',
            status: 'delivered',
            target: 'destination:dest-1',
            externalIdentifier: '#alerts',
            externalUrl: 'https://acme.slack.com/archives/C0ALERTS/p1700000001000100',
            lastError: null,
            providerMetadata: { destinationName: 'Ops channel', resolvedType: 'slack' },
          }),
        ],
      })
    )

    expect(screen.getByText('Slack')).toBeInTheDocument()
    expect(screen.getByText('Ops channel')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /View in Slack \(#alerts\)/ })).toHaveAttribute(
      'href',
      'https://acme.slack.com/archives/C0ALERTS/p1700000001000100'
    )
    expect(screen.queryByRole('button', { name: /Retry/ })).not.toBeInTheDocument()
  })

  it('says whether the PagerDuty incident was closed', () => {
    const pagerDuty = (id: string, providerMetadata: Record<string, unknown>) =>
      createDelivery({
        id,
        channelType: 'pagerduty',
        status: 'delivered',
        lastError: null,
        providerMetadata: { resolvedType: 'pagerduty', ...providerMetadata },
      })
    renderDialog(
      createEvent({
        deliveries: [
          pagerDuty('open', { pagerDutyState: 'open' }),
          pagerDuty('closed', { pagerDutyState: 'resolved' }),
          pagerDuty('stuck', {
            pagerDutyState: 'resolve_failed',
            pagerDutyResolveError: 'PagerDuty is having problems (HTTP 500).',
          }),
        ],
      })
    )

    expect(screen.getAllByText('PagerDuty')).toHaveLength(3)
    expect(screen.getAllByText('Incident resolved in PagerDuty')).toHaveLength(1)
    expect(screen.getByText(/may still be open.*HTTP 500/)).toBeInTheDocument()
  })

  it('shows why a page was left out, and does not call it a failure', () => {
    renderDialog(
      createEvent({
        deliveries: [
          createDelivery({
            channelType: 'pagerduty',
            status: 'failed',
            lastError: 'Not paged: this job failed before this alert rule was created.',
            providerMetadata: { resolvedType: 'pagerduty', pagerDutyState: 'left_out' },
          }),
        ],
      })
    )

    expect(screen.getByText('not paged')).toBeInTheDocument()
    expect(screen.queryByText('failed')).not.toBeInTheDocument()
    expect(screen.getByText(/failed before this alert rule was created/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Page now' })).toBeInTheDocument()
  })

  it('says that a delivery was only simulated', () => {
    renderDialog(
      createEvent({
        deliveries: [
          createDelivery({ status: 'delivered', providerMetadata: { simulated: true } }),
        ],
      })
    )
    expect(screen.getByText('simulated')).toBeInTheDocument()
    expect(screen.queryByText('delivered')).not.toBeInTheDocument()
    expect(screen.getByText('Not sent, because this is a demo.')).toBeInTheDocument()
  })

  it('explains when no channels were configured', () => {
    renderDialog(createEvent({ deliveries: [] }))

    expect(screen.getByText(/No notification channels were configured/i)).toBeInTheDocument()
  })

  it('shows acknowledgement provenance in the header when present', () => {
    renderDialog(
      createEvent({
        acknowledgedAt: '2026-03-24T10:02:00.000Z',
        acknowledgedBy: 'user-1',
        acknowledgedByName: 'Sam Operator',
      })
    )

    expect(screen.getByText('Acknowledged')).toBeInTheDocument()
    expect(screen.getByText(/Acknowledged by Sam Operator ·/)).toBeInTheDocument()
  })

  it('surfaces the coalesced suppression count for suppressed events', () => {
    renderDialog(
      createEvent({
        status: 'suppressed',
        context: { suppressedCount: 3 },
        deliveries: [],
      })
    )

    expect(screen.getByText('×3 suppressed')).toBeInTheDocument()
    expect(screen.getByText('Suppressed Count')).toBeInTheDocument()
  })
})
