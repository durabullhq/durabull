import { describe, expect, it, mock, spyOn } from 'bun:test'
import type { AlertRule } from '@durabull/dal'
import { type CursorState, planHistory, type QueueSnapshot } from './alert-evaluator'
import { advanceHistory, MINUTE_MS, type QueueHistory } from './alert-history'
import { confirmWithEvents, createScanBudget, type SampledQueue } from './alert-queue-sample'
import { SimulatedQueue } from './simulated-queue'

const NOW = Date.parse('2026-03-02T08:00:20.000Z')
const ago = (minutes: number) => NOW - minutes * MINUTE_MS
const stalled = (stalledMinutes: number) =>
  ({ id: 'rule', type: 'queue_stalled', config: { stalledMinutes } }) as unknown as AlertRule

const rate = {
  id: 'rate',
  type: 'failure_rate',
  config: { rate: 0.5, windowMinutes: 10, minSample: 10 },
} as unknown as AlertRule

async function confirmed(
  scan: QueueHistory['scan'],
  command: (...args: Array<string | number>) => Promise<unknown>,
  calls = 10,
  rules = [stalled(5)]
) {
  const queue = {
    keys: { events: 'e', meta: 'm', limiter: 'l' },
    client: Promise.resolve({ defineCommand: () => {}, durabullScanQueueEvents: command }),
  } as unknown as SampledQueue
  const empty = { count: 0, dataPoints: [] }
  const snapshot: QueueSnapshot = {
    queueName: 'orders',
    connectionName: 'Primary Redis',
    jobCounts: { failed: 0, completed: 0, waiting: 3, active: 0 },
    failedMetrics: empty,
    completedMetrics: empty,
    history: {
      failuresFrom: ago(0),
      completionsFrom: null,
      buckets: [{ at: NOW, failed: 20, completed: 0 }],
      gap: null,
      metricCounts: { failed: 0, completed: 0 },
      newestFailure: null,
      work: { since: ago(8), known: true },
      scan,
    },
  }
  const result = await confirmWithEvents(
    queue,
    snapshot,
    rules,
    new Date(NOW),
    planHistory(rules),
    { calls }
  )
  lastError = result.eventsError
  return result.history
}

let lastError: string | undefined
const confirm = async (...args: Parameters<typeof confirmed>) => (await confirmed(...args))?.scan

const nothingFinished = () =>
  mock(async (..._args: Array<string | number>): Promise<unknown> => [0, 0, 1, '', 1, 0, 0, []])
const windowStart = ago(5)
const scanned = (from: number, to: number) => ({
  from,
  to,
  until: to,
  trimmed: false,
  empty: false,
})

describe('confirming with events', () => {
  it('reads only what is new since a scan that covers the window', async () => {
    const command = nothingFinished()
    const scan = await confirm(scanned(ago(60), ago(1)), command)
    expect(Number(command.mock.calls[0]?.[5])).toBeGreaterThan(windowStart)
    expect(scan).toEqual(scanned(ago(60), NOW))
  })

  it('does not join a scan to one that ended before the window', async () => {
    const scan = await confirm(scanned(ago(60), ago(7)), nothingFinished())
    expect(scan).toEqual(scanned(windowStart, NOW))
  })

  it('leaves the rule undecided when the budget of the poll is spent', async () => {
    const command = nothingFinished()
    expect(await confirm(null, command, 0)).toBeNull()
    expect(command).not.toHaveBeenCalled()
  })

  it('remembers that the queue is held although the stream was too long to read', async () => {
    const command = mock(async (): Promise<unknown> => [0, 1, 0, '1-0', 0, 0, ago(9), []])
    const history = await confirmed(null, command, 10, [stalled(5), rate])
    expect(command).toHaveBeenCalledTimes(10)
    expect(history?.scan).toMatchObject({ from: ago(9), trimmed: true })
    expect(history?.work).toEqual({ since: NOW, known: true, held: true })
  })

  it('keeps what it has read when the budget ends halfway', async () => {
    const command = mock(async (): Promise<unknown> => [0, 0, 0, '1-0', 0, 0, ago(3), []])
    expect(await confirm(null, command, 2)).toMatchObject({ from: ago(3), trimmed: true })
    expect(command).toHaveBeenCalledTimes(2)
  })

  it('leaves the rule undecided when Redis refuses the script', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const answers: Array<[string, string]> = [
        ['NOPERM', 'The Redis user lacks a permission.'],
        [
          "NOPERM User acme has no permissions to run the 'evalsha' command",
          'The Redis user is not allowed to run EVALSHA.',
        ],
        ['OOM command not allowed', 'Redis answered with the error OOM.'],
        ['Connection is closed: redis://acme:pw@host', 'The request to Redis failed.'],
      ]
      for (const [message, reason] of answers) {
        const refuse = async () => {
          throw new Error(message)
        }
        expect(await confirm(null, refuse)).toBeNull()
        expect(lastError).toBe(reason)
      }
      expect(warn).toHaveBeenCalledTimes(answers.length)
    } finally {
      warn.mockRestore()
    }
  })
})

describe('counting a failure once although the events are read poll by poll', () => {
  /** `totals` are the failed jobs that each poll finds, read a moment after the poll began. */
  const count = async (queue: SimulatedQueue, totals: number[]) => {
    const plan = planHistory([rate])
    let history: QueueHistory | null = null
    let cursor: CursorState | null = null
    for (const [index, failed] of totals.entries()) {
      const readAt = NOW + index * MINUTE_MS
      const capturedAt = new Date(readAt + 900)
      const none = { count: 0, dataPoints: [] }
      const snapshot: QueueSnapshot = {
        queueName: 'orders',
        connectionName: 'Primary Redis',
        jobCounts: { failed, completed: 0, waiting: 0, active: 0 },
        failedMetrics: none,
        completedMetrics: none,
        readAt,
      }
      const sampled = {
        ...snapshot,
        history: advanceHistory({ previous: history, cursor, snapshot, capturedAt, plan }),
      }
      const confirmed = await confirmWithEvents(
        queue as unknown as SampledQueue,
        sampled,
        [rate],
        capturedAt,
        plan,
        createScanBudget()
      )
      history = confirmed.history ?? null
      cursor = { lastCheckedAt: capturedAt, lastFailedCount: failed, lastCompletedCount: 0 }
    }
    expect(queue.scans).toBeGreaterThan(1)
    return history?.buckets.reduce((sum, bucket) => sum + bucket.failed, 0)
  }
  const failing = (...jobs: Array<[at: number, count: number]>) => {
    const queue = new SimulatedQueue()
    queue.emit('waiting', ago(60))
    for (const [at, jobsAtOnce] of jobs) queue.finish('failed', at, jobsAtOnce)
    return queue
  }
  const second = NOW + MINUTE_MS

  it('that happened while the totals were read', async () => {
    expect(await count(failing([second + 100, 10]), [0, 10, 10, 10])).toBe(10)
  })

  it('that left no event', async () => {
    expect(await count(failing(), [0, 10, 10, 10])).toBe(10)
    expect(await count(failing([second - 5_000, 10]), [0, 10, 15, 15])).toBe(15)
  })

  it('that the totals never showed', async () => {
    const queue = failing([second + 100, 10], [second + 30_000, 5])
    expect(await count(queue, [0, 10, 10, 10])).toBe(15)
  })
})
