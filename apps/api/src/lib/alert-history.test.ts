import { describe, expect, it } from 'bun:test'
import type { QueueSnapshot } from './alert-evaluator'
import {
  advanceHistory,
  countInWindow,
  type HistoryPlan,
  MINUTE_MS,
  type QueueHistory,
  restoreHistory,
  serializeHistory,
} from './alert-history'

const START = Date.parse('2026-03-02T08:00:20.000Z')

function snapshot(failed: number, completed: number, waiting = 0): QueueSnapshot {
  return {
    queueName: 'orders',
    connectionName: 'Primary Redis',
    jobCounts: { failed, completed, waiting, active: 0 },
    failedMetrics: { count: failed, dataPoints: [] },
    completedMetrics: { count: completed, dataPoints: [] },
  }
}

/** One poll a minute, through storage each time, with these totals added per minute. */
function watch(minutes: number, plan: HistoryPlan, failed: number, completed: number) {
  let history: QueueHistory | null = null
  let now = START
  for (let minute = 0; minute <= minutes; minute += 1) {
    now = START + minute * MINUTE_MS
    const previous: QueueHistory | null =
      history && restoreHistory(JSON.parse(JSON.stringify(serializeHistory(history))))
    if (history) expect(previous).toEqual(history)
    history = advanceHistory({
      previous,
      cursor:
        minute === 0
          ? null
          : {
              lastCheckedAt: new Date(now - MINUTE_MS),
              lastFailedCount: (minute - 1) * failed,
              lastCompletedCount: (minute - 1) * completed,
            },
      snapshot: snapshot(minute * failed, minute * completed, 5),
      capturedAt: new Date(now),
      plan,
    })
  }
  if (!history) throw new Error('No polls')
  return { history, now, bytes: JSON.stringify(serializeHistory(history)).length }
}

describe('alert history', () => {
  it('counts any window to the minute up to 20 minutes, and within a tenth beyond', () => {
    const plan = { failureMinutes: 1440, countCompletions: true, trackWork: true }
    const { history, now, bytes } = watch(3000, plan, 12, 345)
    for (const minutes of [1, 5, 15, 20, 21, 45, 60, 90, 240, 700, 1000, 1440]) {
      const { failed, completed } = countInWindow(history, now, minutes)
      expect(failed).toBeGreaterThanOrEqual(12 * minutes)
      expect(failed).toBeLessThanOrEqual(12 * (minutes * (minutes > 20 ? 1.1 : 1) + 1))
      expect(completed / failed).toBe(345 / 12)
    }
    expect(bytes).toBeLessThan(1_300)
    console.log('bytes, 1440 min, busy:', bytes)
  })

  it('takes little room for usual rules', () => {
    const small = (plan: HistoryPlan, failed: number) => watch(200, plan, failed, 345).bytes
    const threshold = { failureMinutes: 15, countCompletions: false, trackWork: true }
    const sizes = {
      healthy: small(threshold, 0),
      failing: small(threshold, 12),
      rate: small({ ...threshold, countCompletions: true }, 12),
      rate60: small({ ...threshold, failureMinutes: 60, countCompletions: true }, 12),
    }
    console.log('bytes', sizes)
    expect(sizes.healthy).toBeLessThan(100)
    expect(sizes.rate).toBeLessThan(300)
  })

  it('starts anew instead of trusting a row it cannot read', () => {
    for (const value of [
      undefined,
      null,
      'text',
      {},
      { v: 2, f: START },
      { v: 1, f: START, b: [1, 2] },
      { v: 1, f: START, b: [1, 2, 'x'] },
      { v: 1, f: START, b: Array(3_000).fill(1) },
    ]) {
      expect(restoreHistory(value)).toBeNull()
    }
  })
})
