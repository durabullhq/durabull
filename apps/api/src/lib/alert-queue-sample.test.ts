import { describe, expect, it, mock, spyOn } from 'bun:test'
import type { AlertRule } from '@durabull/dal'
import { planHistory, type QueueSnapshot } from './alert-evaluator'
import { MINUTE_MS, type QueueHistory } from './alert-history'
import { confirmWithEvents, type SampledQueue } from './alert-queue-sample'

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
  return result.history
}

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
      const refuse = async () => {
        throw new Error('NOPERM')
      }
      expect(await confirm(null, refuse)).toBeNull()
      expect(warn).toHaveBeenCalledTimes(1)
    } finally {
      warn.mockRestore()
    }
  })
})
