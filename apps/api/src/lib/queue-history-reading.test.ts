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
    keptCompleted: 0,
    keptFailed: 0,
    oldestWaitingSeconds: null,
    ...overrides,
  }
}

describe('queue history reading', () => {
  it('adds up the lists of jobs that wait and tells missing keys from zeros', () => {
    expect(parseQueueReading('3 1 2 4 5 6 7 -1 -1 0 8 9 1 60')).toEqual({
      waiting: 6,
      delayed: 4,
      active: 5,
      waitingChildren: 6,
      failed: 7,
      jobCounter: null,
      metricsCompleted: null,
      metricsFailed: 0,
      keptCompleted: 8,
      keptFailed: 9,
      oldestWaitingSeconds: 60,
    })
  })

  it('treats a queue without keys and an unreadable one as absent, not as empty', () => {
    expect(parseQueueReading('0 0 0 0 0 0 0 -1 -1 -1 0 0 0 -1')).toBeNull()
    expect(parseQueueReading('0 0 0 0 0 0 0 -1 -1 -1 0 0 1 -1')).not.toBeNull()
    for (const broken of ['', undefined, null, '1 2', 'a b c d e f g h i j k l m n']) {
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
        reading({ jobCounter: 150, waiting: 20, keptCompleted: 38, keptFailed: 2, failed: 2 })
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

  it('still knows the failures when only completed jobs are removed', () => {
    expect(
      measureThroughput(
        reading({ failed: 4 }),
        reading({ jobCounter: 150, failed: 6, keptFailed: 2 })
      )
    ).toMatchObject({ completed: null, failures: 2 })
  })

  it('does not trust a failed set that may have been capped', () => {
    expect(
      measureThroughput(reading(), reading({ jobCounter: 150, failed: 10, keptFailed: 10 }))
    ).toMatchObject({ failures: null, gap: 'untraceable' })
  })

  it('does not report zero when retried jobs finished and were removed', () => {
    expect(measureThroughput(reading({ failed: 5 }), reading({ failed: 0 })).completed).toBeNull()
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
    expect(toHistoryEntry(reading({ waiting: 1 }), undefined)).toMatchObject({
      waiting: 1,
      addedUnknown: 1,
      completedUnknown: 1,
      failuresUnknown: 1,
      gap: 'baseline',
    })
    // The row itself says that nothing in it could be counted.
    expect(toHistoryEntry(reading(), null)).toMatchObject({ addedUnknown: 0, gap: null })
  })
})
