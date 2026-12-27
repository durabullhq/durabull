import { describe, expect, it } from 'bun:test'
import {
  measureThroughput,
  parseQueueReading,
  type QueueReading,
  toHistoryEntry,
} from './queue-history-reading'

function reading(overrides: Partial<QueueReading> = {}): QueueReading {
  return {
    waiting: 0,
    delayed: 0,
    active: 0,
    waitingChildren: 0,
    failed: 0,
    jobCounter: 100,
    metricsCompleted: null,
    metricsFailed: null,
    completed: 0,
    recentCompleted: 0,
    recentFailed: 0,
    aheadCompleted: 0,
    aheadFailed: 0,
    oldestWaitingSeconds: null,
    ...overrides,
  }
}

describe('queue history reading', () => {
  it('adds up the lists of jobs that wait and tells missing keys from zeros', () => {
    expect(parseQueueReading('3 1 2 4 5 6 7 -1 -1 0 8 9 1 20 3 4 60')).toEqual({
      waiting: 6,
      delayed: 4,
      active: 5,
      waitingChildren: 6,
      failed: 7,
      jobCounter: null,
      metricsCompleted: null,
      metricsFailed: 0,
      completed: 20,
      recentCompleted: 8,
      recentFailed: 9,
      aheadCompleted: 3,
      aheadFailed: 4,
      oldestWaitingSeconds: 60,
    })
  })

  it('treats a queue without keys and an unreadable one as absent, not as empty', () => {
    expect(parseQueueReading('0 0 0 0 0 0 0 -1 -1 -1 0 0 0 0 0 0 -1')).toBeNull()
    expect(parseQueueReading('0 0 0 0 0 0 0 -1 -1 -1 0 0 1 0 0 0 -1')).not.toBeNull()
    for (const broken of ['', undefined, null, '1 2', 'a b c d e f g h i j k l m n o p q']) {
      expect(parseQueueReading(broken)).toBeNull()
    }
  })

  it('uses the counters of the workers when they keep them', () => {
    expect(
      measureThroughput(
        reading({ metricsCompleted: 10, metricsFailed: 1 }),
        reading({ jobCounter: 150, metricsCompleted: 55, metricsFailed: 6 })
      )
    ).toEqual({ added: 50, completed: 45, failures: 5, gap: null })
  })

  it('counts from the first finished job when the counters appear', () => {
    const result = measureThroughput(reading(), reading({ jobCounter: 103, metricsCompleted: 3 }))
    expect(result).toMatchObject({ completed: 3, failures: 0 })
  })

  it('counts the finished jobs Redis kept when they account for all that left', () => {
    expect(
      measureThroughput(
        reading({ waiting: 10 }),
        reading({ jobCounter: 150, waiting: 20, completed: 38, recentFailed: 2, failed: 2 })
      )
    ).toEqual({ added: 50, completed: 38, failures: 2, gap: null })
  })

  it('does not report zero completions when finished jobs are removed', () => {
    expect(measureThroughput(reading(), reading({ jobCounter: 150 }))).toEqual({
      added: 50,
      completed: null,
      failures: null,
      gap: 'untraceable',
    })
    // The backlog shrinks without anything being added.
    expect(measureThroughput(reading({ waiting: 5 }), reading()).completed).toBeNull()
    // Stale counters of workers that no longer keep them do not turn into a zero either.
    expect(
      measureThroughput(
        reading({ metricsCompleted: 7 }),
        reading({ metricsCompleted: 7, jobCounter: 150 })
      ).completed
    ).toBeNull()
  })

  it('does not guess how many of the jobs that are gone had failed', () => {
    expect(
      measureThroughput(
        reading({ failed: 4 }),
        reading({ jobCounter: 150, failed: 6, recentFailed: 2 })
      )
    ).toMatchObject({ completed: null, failures: null, gap: 'untraceable' })
  })

  it('does not trust a failed set that may have been capped', () => {
    expect(
      measureThroughput(reading(), reading({ jobCounter: 150, failed: 10, recentFailed: 10 }))
    ).toMatchObject({ failures: null, gap: 'untraceable' })
  })

  it('does not report zero when retried jobs finished and were removed', () => {
    expect(measureThroughput(reading({ failed: 5 }), reading({ failed: 0 })).completed).toBeNull()
  })

  it('never reports zero failures when failed jobs were removed', () => {
    // 1,000 jobs, 20 of them failed and are gone.
    expect(
      measureThroughput(
        reading(),
        reading({ jobCounter: 1_100, completed: 980, recentCompleted: 980 })
      )
    ).toEqual({ added: 1_000, completed: 980, failures: null, gap: 'untraceable' })
    // Both are removed, and an older failed job says nothing about the new ones.
    expect(
      measureThroughput(reading({ failed: 1 }), reading({ jobCounter: 200, failed: 1 }))
    ).toEqual({ added: 100, completed: null, failures: null, gap: 'untraceable' })
  })

  it('uses the higher count when only some workers keep metrics, and says so if both miss', () => {
    const before = reading({ metricsCompleted: 0 })
    const after = { jobCounter: 1_100, metricsCompleted: 500 }
    expect(measureThroughput(before, reading({ ...after, completed: 1_000 }))).toEqual({
      added: 1_000,
      completed: 1_000,
      failures: 0,
      gap: null,
    })
    expect(measureThroughput(before, reading(after))).toEqual({
      added: 1_000,
      completed: 500,
      failures: null,
      gap: 'incomplete',
    })
  })

  it('counts jobs of workers whose clocks run ahead once', () => {
    const first = reading({ completed: 100, recentCompleted: 100, aheadCompleted: 40 })
    // The 40 are still later than the first reading, and 60 new ones were added.
    const second = reading({ jobCounter: 160, completed: 160, recentCompleted: 100 })
    expect(measureThroughput(first, second)).toMatchObject({ completed: 60, gap: null })
  })

  it('does not lose jobs of workers whose clocks are behind', () => {
    const second = reading({ jobCounter: 160, completed: 160, recentCompleted: 45 })
    expect(measureThroughput(reading({ completed: 100 }), second)).toMatchObject({
      completed: 60,
      gap: null,
    })
  })

  it('follows failed jobs that were retried', () => {
    const before = reading({ failed: 5 })
    expect(measureThroughput(before, reading({ failed: 1, completed: 4 }))).toMatchObject({
      completed: 4,
      gap: null,
    })
    // One of the five finished and was removed.
    expect(measureThroughput(before, reading({ failed: 0, completed: 4 }))).toMatchObject({
      completed: null,
      gap: 'untraceable',
    })
  })

  it('counts on when a capped set of finished jobs stays as large as it was', () => {
    const before = reading({ completed: 1_000, failed: 5_000 })
    const after = { completed: 1_000, recentCompleted: 90, failed: 5_000, recentFailed: 10 }
    expect(measureThroughput(before, reading({ jobCounter: 200, ...after }))).toEqual({
      added: 100,
      completed: 90,
      failures: 10,
      gap: null,
    })
  })

  it('reports a true zero for a queue in which nothing happened', () => {
    const still = reading({ waiting: 3, failed: 2 })
    expect(measureThroughput(still, still)).toEqual({
      added: 0,
      completed: 0,
      failures: 0,
      gap: null,
    })
  })

  it('starts over when a counter went backwards', () => {
    const lost = { added: null, completed: null, failures: null, gap: 'reset' } as const
    expect(measureThroughput(reading(), reading({ jobCounter: 3 }))).toEqual(lost)
    expect(measureThroughput(reading(), reading({ jobCounter: null }))).toEqual(lost)
    expect(measureThroughput(reading({ metricsCompleted: 9 }), reading())).toEqual(lost)
  })

  it('marks counts as unknown for a queue that is new to an otherwise complete sample', () => {
    expect(toHistoryEntry(reading({ waiting: 1 }), undefined, 300)).toMatchObject({
      waiting: 1,
      addedUnknown: 300,
      completedUnknown: 300,
      failuresUnknown: 300,
      gap: 'baseline',
    })
    // The row itself says that nothing in it could be counted.
    expect(toHistoryEntry(reading(), null, 0)).toMatchObject({ addedUnknown: 0, gap: null })
  })
})
