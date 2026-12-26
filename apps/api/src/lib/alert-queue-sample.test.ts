import { describe, expect, it, mock, spyOn } from 'bun:test'
import type { AlertRule } from '@durabull/dal'
import { planHistory, type QueueSnapshot } from './alert-evaluator'
import { MINUTE_MS, type QueueHistory } from './alert-history'
import { confirmWithEvents, type SampledQueue } from './alert-queue-sample'

const NOW = Date.parse('2026-03-02T08:00:20.000Z')
const ago = (minutes: number) => NOW - minutes * MINUTE_MS
const stalled = (stalledMinutes: number) =>
  ({ id: 'rule', type: 'queue_stalled', config: { stalledMinutes } }) as unknown as AlertRule

async function confirm(
  scan: QueueHistory['scan'],
  command: (...args: Array<string | number>) => Promise<unknown>,
  calls = 10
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
      buckets: [],
      metricCounts: { failed: 0, completed: 0 },
      work: { since: ago(8), known: true },
      scan,
    },
  }
  const rules = [stalled(5)]
  const result = await confirmWithEvents(
    queue,
    snapshot,
    rules,
    new Date(NOW),
    planHistory(rules),
    { calls }
  )
  return result.history?.scan
}

const nothingFinished = () =>
  mock(async (..._args: Array<string | number>): Promise<unknown> => [0, 0, 1, '', 1, 0, 0, []])
const windowStart = Math.floor(ago(5) / MINUTE_MS) * MINUTE_MS

describe('confirming with events', () => {
  it('reads only what is new since a scan that covers the window', async () => {
    const command = nothingFinished()
    const scan = await confirm({ from: ago(60), to: ago(1), trimmed: false }, command)
    expect(Number(command.mock.calls[0]?.[5])).toBeGreaterThan(windowStart)
    expect(scan).toEqual({ from: ago(60), to: NOW, trimmed: false })
  })

  it('does not join a scan to one that ended before the window', async () => {
    const scan = await confirm({ from: ago(60), to: ago(7), trimmed: false }, nothingFinished())
    expect(scan).toEqual({ from: windowStart, to: NOW, trimmed: false })
  })

  it('leaves the rule undecided when the budget of the poll is spent', async () => {
    const command = nothingFinished()
    expect(await confirm(null, command, 0)).toBeNull()
    expect(command).not.toHaveBeenCalled()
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
