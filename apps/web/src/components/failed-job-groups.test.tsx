import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { describeRetryResult, FailedJobGroups } from '@/components/failed-job-groups'
import type { FailedJobGroupsResponse } from '@/hooks/use-queues'
import { ApiError } from '@/lib/api'
import { setTestEntitlement } from '@/test/entitlement'

const { query, refetch, mutation, mutate, requestUpgrade, toast } = vi.hoisted(() => ({
  query: { current: {} as Record<string, unknown> },
  refetch: vi.fn(),
  mutation: { isPending: false },
  mutate: vi.fn(),
  requestUpgrade: vi.fn(),
  toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() },
}))

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, params }: { children: React.ReactNode; params: { jobId: string } }) => (
    <a href={`/jobs/${params.jobId}`}>{children}</a>
  ),
}))
vi.mock('sonner', () => ({ toast }))
vi.mock('@/lib/billing', () => ({ requestUpgrade }))
vi.mock('@/hooks/use-queues', () => ({
  useFailedJobGroups: () => ({ isFetching: false, error: null, refetch, ...query.current }),
  useRetryFailedJobGroup: () => ({ ...mutation, mutate }),
}))

const listing: FailedJobGroupsResponse = {
  groups: [
    {
      id: 'a'.repeat(32),
      jobName: 'send',
      pattern: 'Order <n> not found',
      count: 700,
      firstSeen: 1_000,
      lastSeen: 9_000,
      example: { jobId: 'job-9', reason: 'Order 9 not found' },
    },
    {
      id: 'b'.repeat(32),
      jobName: 'render',
      pattern: null,
      count: 1,
      firstSeen: 2_000,
      lastSeen: 2_000,
      example: { jobId: 'job-2', reason: null },
    },
  ],
  rest: { groups: 0, jobs: 0 },
  examined: 701,
  total: 701,
  limited: false,
  window: { newest: 9_000, oldest: 1_000, oldestJobId: 'job-1' },
}
const settled = { matched: 700, retried: 700, skipped: 0, failed: 0, remaining: 0, errors: [] }

function renderGroups(isPaused = false) {
  return render(
    <FailedJobGroups orgSlug="acme" connectionId="c" queueName="emails" isPaused={isPaused} />
  )
}

describe('FailedJobGroups', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    query.current = { data: listing }
    mutation.isPending = false
  })

  it('shows every cause with its count and newest job', () => {
    renderGroups()
    const row = screen.getByRole('row', { name: /Order <n> not found/ })
    expect(within(row).getByText('700')).toBeInTheDocument()
    expect(within(row).getByRole('link', { name: 'Newest job job-9' })).toHaveAttribute(
      'href',
      '/jobs/job-9'
    )
    expect(screen.getByText('No failure reason recorded')).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('701 failed jobs examined')
  })

  it('says when only the newest jobs were examined, and sums up the rest', () => {
    query.current = {
      data: {
        ...listing,
        limited: true,
        examined: 1_000,
        total: 5_432,
        rest: { groups: 7, jobs: 299 },
      },
    }
    renderGroups()
    expect(screen.getByRole('status')).toHaveTextContent(
      'Newest 1,000 of 5,432 failed jobs examined. Older ones are not counted.'
    )
    expect(screen.getByRole('row', { name: /7 more errors/ })).toHaveTextContent('299')
  })

  it('retries one group after a confirmation', async () => {
    const user = userEvent.setup()
    renderGroups()
    await user.click(screen.getByRole('button', { name: /Retry these: 700 jobs send/ }))
    expect(mutate).not.toHaveBeenCalled()

    const dialog = screen.getByRole('dialog', { name: 'Retry 700 jobs?' })
    expect(dialog).toHaveTextContent('Order <n> not found')
    await user.click(within(dialog).getByRole('button', { name: 'Retry these' }))

    expect(mutate).toHaveBeenCalledTimes(1)
    expect(mutate.mock.calls[0][0]).toEqual({
      queueName: 'emails',
      groupId: 'a'.repeat(32),
      window: listing.window,
    })
  })

  it('retries what was confirmed when the listing is refreshed behind the dialog', async () => {
    const user = userEvent.setup()
    const { rerender } = renderGroups()
    await user.click(screen.getByRole('button', { name: /Retry these: 700/ }))
    query.current = {
      data: { ...listing, window: { newest: 99_000, oldest: 50_000, oldestJobId: 'x' } },
    }
    rerender(<FailedJobGroups orgSlug="acme" connectionId="c" queueName="emails" />)
    await user.click(screen.getByRole('button', { name: 'Retry these' }))
    expect(mutate.mock.calls[0][0].window).toEqual(listing.window)
  })

  it('retries nothing when the person cancels', async () => {
    const user = userEvent.setup()
    renderGroups()
    await user.click(screen.getByRole('button', { name: /Retry these: 700/ }))
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(mutate).not.toHaveBeenCalled()
  })

  it('cannot be sent twice while a retry is running', async () => {
    const user = userEvent.setup()
    const { rerender } = renderGroups()
    await user.click(screen.getByRole('button', { name: /Retry these: 700/ }))
    mutation.isPending = true
    rerender(<FailedJobGroups orgSlug="acme" connectionId="c" queueName="emails" />)
    expect(screen.getByRole('button', { name: 'Retrying…' })).toBeDisabled()
  })

  it('warns that jobs of a paused queue will wait', async () => {
    const user = userEvent.setup()
    renderGroups(true)
    await user.click(screen.getByRole('button', { name: /Retry these: 700/ }))
    expect(screen.getByRole('dialog')).toHaveTextContent('The queue is paused')
  })

  it('offers the upgrade for many jobs and still retries a single one', async () => {
    const user = userEvent.setup()
    setTestEntitlement({ plan: 'free' })
    renderGroups()
    await user.click(screen.getByRole('button', { name: /Retry these: 700/ }))
    expect(requestUpgrade).toHaveBeenCalledWith('jobs.bulk_recovery')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /Retry these: 1 job render/ }))
    expect(screen.getByRole('dialog', { name: 'Retry 1 job?' })).toBeInTheDocument()
  })

  it('reports the result, and leaves plan denials to the upgrade prompt', async () => {
    const user = userEvent.setup()
    renderGroups()
    await user.click(screen.getByRole('button', { name: /Retry these: 700/ }))
    await user.click(screen.getByRole('button', { name: 'Retry these' }))
    const { onSuccess, onError } = mutate.mock.calls[0][1]
    onSuccess(settled)
    expect(toast.success).toHaveBeenCalledWith('Retried 700 jobs', { description: undefined })
    onError(
      new ApiError('Upgrade', 403, {
        code: 'feature_not_entitled',
        feature: 'jobs.bulk_recovery',
        requiredPlan: 'team',
        error: 'Upgrade required',
        message: 'Upgrade',
        billingUrl: null,
      })
    )
    expect(toast.error).not.toHaveBeenCalled()
    onError(new Error('Request timed out.'))
    expect(toast.error).toHaveBeenCalledTimes(1)
  })

  it('shows an empty queue, a failed load and a failed refresh', async () => {
    const user = userEvent.setup()
    query.current = {
      data: { ...listing, groups: [], examined: 0, total: 0, window: null },
    }
    const { rerender } = renderGroups()
    expect(screen.getByText('No failed jobs')).toBeInTheDocument()

    query.current = { error: new Error('Redis is away') }
    rerender(<FailedJobGroups orgSlug="acme" connectionId="c" queueName="emails" />)
    expect(screen.getByText('Redis is away')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Try again' }))
    expect(refetch).toHaveBeenCalledTimes(1)

    query.current = { data: listing, error: new Error('Redis is away') }
    rerender(<FailedJobGroups orgSlug="acme" connectionId="c" queueName="emails" />)
    expect(screen.getByRole('status')).toHaveTextContent('Refresh failed: Redis is away')
    expect(screen.getByText('Order <n> not found')).toBeInTheDocument()
  })
})

describe('describeRetryResult', () => {
  it('accounts for every job', () => {
    expect(describeRetryResult({ ...settled, retried: 690, skipped: 10 })).toEqual({
      tone: 'success',
      title: 'Retried 690 jobs',
      description: '10 jobs skipped: no longer failed.',
    })
    expect(
      describeRetryResult({ ...settled, retried: 600, failed: 25, remaining: 75 })
    ).toMatchObject({
      tone: 'warning',
      description:
        '25 jobs could not be retried. 75 jobs not attempted. Retry the group again to continue.',
    })
    expect(describeRetryResult({ ...settled, retried: 0, failed: 25, remaining: 675 }).tone).toBe(
      'error'
    )
    expect(describeRetryResult({ ...settled, matched: 0, retried: 0 }).title).toBe(
      'Nothing left to retry'
    )
  })
})
