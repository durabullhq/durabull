import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { cloneElement, type ReactElement } from 'react'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const fetchApi = vi.hoisted(() => vi.fn())
vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  fetchApi,
}))
vi.mock('@/hooks/use-entitlement', () => ({
  useEntitlement: () => ({ canManageBilling: false }),
}))
// jsdom has no layout, so the size that ResponsiveContainer would measure is given.
vi.mock('recharts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('recharts')>()),
  ResponsiveContainer: ({
    children,
  }: {
    children: ReactElement<{ width: number; height: number }>
  }) => cloneElement(children, { width: 700, height: 300 }),
}))

import { QueueHistory, QueueHistoryView } from './queue-history'
import { formatQueueAge, summarizeQueueHistory } from './queue-history-summary'
import type { QueueHistoryPoint, QueueHistoryResponse } from './queue-history-types'

// The charts are a lazy chunk. Loading it here keeps its load time out of the tests' timeouts.
beforeAll(() => import('./queue-history-charts').then(() => {}), 60_000)

const HOUR_MS = 3_600_000
const start = Math.floor(Date.now() / HOUR_MS) * HOUR_MS - 3 * HOUR_MS

function point(index: number, overrides: Partial<QueueHistoryPoint> = {}): QueueHistoryPoint {
  return {
    capturedAt: new Date(start + index * HOUR_MS).toISOString(),
    sampleCount: 12,
    waiting: 10,
    delayed: 0,
    active: 1,
    failed: 2,
    oldestWaitingSeconds: 90,
    addedPerMinute: 4,
    completedPerMinute: 3,
    failedPerMinute: 1,
    ...overrides,
  }
}

const GAP: Partial<QueueHistoryPoint> = {
  sampleCount: 0,
  waiting: null,
  delayed: null,
  active: null,
  failed: null,
  oldestWaitingSeconds: null,
  addedPerMinute: null,
  completedPerMinute: null,
  failedPerMinute: null,
}

function response(overrides: Partial<QueueHistoryResponse> = {}): QueueHistoryResponse {
  const series = overrides.series ?? [point(0), point(1), point(2)]
  return {
    collectionEnabled: true,
    sampleIntervalMinutes: 5,
    latestSampleAt: new Date(Date.now() - 6 * 60_000).toISOString(),
    coverage: {
      limit: 2_000,
      queueCount: 3,
      sampledQueues: 3,
      sampledThrough: null,
      readable: true,
      included: true,
    },
    range: {
      from: new Date(start).toISOString(),
      to: new Date(start + 2 * HOUR_MS).toISOString(),
      bucketMinutes: 60,
      totalBuckets: series.length,
      sampledBuckets: series.filter((entry) => entry.sampleCount > 0).length,
    },
    completed: { status: 'available', reason: null },
    failed: { status: 'available', reason: null },
    uncountedQueues: 0,
    previous: { available: true, offsetDays: 7, series: null },
    planHistoryDays: null,
    retentionDays: 30,
    rangeClamped: false,
    ...overrides,
    series,
  }
}

function view(
  data: QueueHistoryResponse,
  { compare = false, scope = 'queue' }: { compare?: boolean; scope?: 'queue' | 'connection' } = {}
) {
  return render(
    <QueueHistoryView data={data} scope={scope} compare={compare} onCompareChange={() => {}} />
  )
}

const empty = (overrides: Partial<QueueHistoryResponse>) =>
  response({ series: [point(0, GAP), point(1, GAP)], ...overrides })

describe('QueueHistoryView', () => {
  it('says when the first points will appear', () => {
    view(empty({ latestSampleAt: null }))
    expect(screen.getByText('Collecting queue history')).toBeTruthy()
    expect(screen.getByText(/first points appear in about 5 minutes/)).toBeTruthy()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('tells apart collection that is off, a queue beyond the limit, and an empty range', () => {
    const { rerender } = view(empty({ collectionEnabled: false, latestSampleAt: null }))
    expect(screen.getByText('Queue history is turned off')).toBeTruthy()
    const show = (data: QueueHistoryResponse) =>
      rerender(
        <QueueHistoryView data={data} scope="queue" compare={false} onCompareChange={() => {}} />
      )
    show(
      empty({
        coverage: {
          limit: 2_000,
          queueCount: 5_000,
          sampledQueues: 2_000,
          sampledThrough: 'm',
          readable: true,
          included: false,
        },
      })
    )
    expect(screen.getByText('This queue is not recorded')).toBeTruthy()
    show(empty({}))
    expect(screen.getByText('No history in this range')).toBeTruthy()
  })

  it('says when the Redis user may not read the queues', () => {
    const coverage = {
      limit: 2_000,
      queueCount: 3,
      sampledQueues: 0,
      sampledThrough: null,
      readable: false,
      included: true,
    }
    const { unmount } = view(empty({ coverage }), { scope: 'connection' })
    expect(screen.getByText('Durabull may not read these queues')).toBeTruthy()
    expect(screen.getByText(/EVAL and EVALSHA/)).toBeTruthy()
    expect(screen.getByText('No access')).toBeTruthy()
    unmount()
    // Access was lost while there is still history to show.
    view(response({ coverage }), { scope: 'connection' })
    expect(screen.getByTestId('queue-history-no-access').textContent).toContain('EVALSHA')
    expect(screen.queryByText(/queues are recorded/)).toBeNull()
  })

  it('draws a gap as a gap, and a point without neighbours as a dot', async () => {
    const { container } = view(response({ series: [point(0), point(1, GAP), point(2), point(3)] }))
    await waitFor(() => expect(container.querySelectorAll('.recharts-line-curve').length).toBe(8))
    const waiting = container.querySelector('.recharts-line-curve')?.getAttribute('d') ?? ''
    expect(waiting.match(/M/g)).toHaveLength(2)
    expect(container.querySelectorAll('circle[r="2"]').length).toBe(8)
  })

  it('explains missing completed jobs instead of showing zero', async () => {
    const { container } = view(
      response({
        completed: { status: 'unavailable', reason: 'untraceable' },
        series: [0, 1, 2].map((index) => point(index, { completedPerMinute: null })),
      })
    )
    const note = screen.getByTestId('queue-history-counts')
    expect(note.textContent).toContain('The number of completed jobs is not known.')
    expect(note.textContent).toContain('removeOnComplete')
    expect(screen.getByText('not available')).toBeTruthy()
    await waitFor(() => expect(container.querySelectorAll('.recharts-line-curve').length).toBe(7))
    expect(screen.queryByText('Completed/min')).toBeNull()
  })

  it('names how many queues of a connection are not counted or not recorded', () => {
    view(
      response({
        completed: { status: 'partial', reason: 'untraceable' },
        uncountedQueues: 2,
        coverage: {
          limit: 2_000,
          queueCount: 5_000,
          sampledQueues: 2_000,
          sampledThrough: 'm',
          readable: true,
          included: true,
        },
      }),
      { scope: 'connection' }
    )
    expect(screen.getByTestId('queue-history-counts').textContent).toContain('In 2 queues, more')
    expect(screen.getByText('2,000 of 5,000 queues are recorded.')).toBeTruthy()
  })

  it('says when counts may be too low, and when Redis was too slow for all queues', () => {
    const incomplete = { status: 'partial', reason: 'incomplete' } as const
    view(
      response({
        completed: incomplete,
        failed: incomplete,
        coverage: {
          limit: 2_000,
          queueCount: 1_500,
          sampledQueues: 800,
          sampledThrough: 'm',
          readable: true,
          included: true,
        },
      }),
      { scope: 'connection' }
    )
    const note = screen.getByTestId('queue-history-counts').textContent
    expect(note).toContain('Some completed and failed jobs may not be counted.')
    expect(note).toContain('only some of them keep metrics')
    expect(screen.getByText(/answered too slowly/)).toBeTruthy()
  })

  it('compares with the earlier week and marks the change', async () => {
    const earlier = [0, 1, 2].map((index) => point(index, { waiting: 8 }))
    view(response({ previous: { available: true, offsetDays: 7, series: earlier } }), {
      compare: true,
    })
    expect(screen.getByText('+25% vs 7d earlier')).toBeTruthy()
    const legend = await screen.findByText('Waiting, 7 days earlier')
    // The legend shows the dashes of the line, and its colour differs from that of today's line.
    const swatch = legend.parentElement?.querySelector('line')
    expect(swatch?.getAttribute('stroke-dasharray')).toBe('4 3')
    const today = screen.getAllByText('Waiting').map((label) => label.parentElement)
    expect(today.some((entry) => entry?.querySelector('span[style]'))).toBe(true)
    expect(today.some((entry) => entry?.querySelector('line'))).toBe(false)
    expect(
      screen.getByRole('button', { name: /week over week/ }).getAttribute('aria-pressed')
    ).toBe('true')
  })

  it('shows which plan a longer range or a comparison needs', () => {
    view(
      response({
        planHistoryDays: 1,
        retentionDays: 1,
        rangeClamped: true,
        previous: { available: false, reason: 'plan', offsetDays: 7, requiredDays: 14 },
      }),
      { compare: true }
    )
    expect(screen.getByTestId('queue-history-clamped').textContent).toContain('last 24 hours')
    expect(screen.getByTestId('plan-badge').textContent).toBe('Team')
    expect(screen.getByTestId('queue-history-compare-locked').textContent).toContain('14 days')
  })

  it('turns the comparison off where no plan could offer it', () => {
    view(
      response({
        previous: { available: false, reason: 'range', offsetDays: 14, requiredDays: 44 },
      })
    )
    const button = screen.getByRole('button', { name: /2 weeks earlier/ })
    expect((button as HTMLButtonElement).disabled).toBe(true)
    expect(screen.queryByTestId('plan-badge')).toBeNull()
  })
})

describe('QueueHistory', () => {
  beforeEach(() => fetchApi.mockReset())

  it('asks for the queue by its encoded name and for the earlier period on demand', async () => {
    fetchApi.mockResolvedValue(response())
    render(
      <QueryClientProvider client={new QueryClient()}>
        <QueueHistory connectionId="c1" queueName="a/b {x}?" windowMinutes={1_440} />
      </QueryClientProvider>
    )
    fireEvent.click(await screen.findByRole('button', { name: /week over week/ }))
    await waitFor(() => expect(fetchApi).toHaveBeenCalledTimes(2))
    expect(fetchApi.mock.calls.map(([path]) => path)).toEqual([
      '/api/c/c1/queues/a%2Fb%20%7Bx%7D%3F/history?windowMinutes=1440&compare=false',
      '/api/c/c1/queues/a%2Fb%20%7Bx%7D%3F/history?windowMinutes=1440&compare=true',
    ])
  })
})

describe('queue history summary', () => {
  it('compares only buckets that both periods know', () => {
    const summary = summarizeQueueHistory(
      [point(0, { waiting: 10 }), point(1, { waiting: 1_000 }), point(2, GAP)],
      [point(0, { waiting: 20 }), point(1, GAP), point(2, { waiting: 5 })],
      'waiting'
    )
    expect(summary).toEqual({ average: 505, peak: 1_000, changePercent: -50 })
  })

  it('has no change when the earlier value was zero or unknown', () => {
    expect(summarizeQueueHistory([point(0)], [point(0, { waiting: 0 })], 'waiting')).toMatchObject({
      changePercent: null,
    })
    expect(summarizeQueueHistory([point(0, GAP)], null, 'waiting')).toEqual({
      average: null,
      peak: null,
      changePercent: null,
    })
  })

  it('formats ages', () => {
    expect([5, 90, 5_400, 50_000, 200_000].map(formatQueueAge)).toEqual([
      '5s',
      '1.5m',
      '1.5h',
      '14h',
      '2.3d',
    ])
  })
})
