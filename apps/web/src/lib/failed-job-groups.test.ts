import { describe, expect, it } from 'vitest'
import { describeRetryResult, splitLongReason } from './failed-job-groups'

const all = {
  requested: 700,
  retried: 700,
  skipped: 0,
  failed: 0,
  unconfirmed: 0,
  remaining: 0,
  errors: [],
}

describe('describeRetryResult', () => {
  it('confirms a retry of every job', () => {
    expect(describeRetryResult(all)).toEqual({ tone: 'success', title: 'Retried 700 jobs' })
  })

  it('mentions the jobs that were gone', () => {
    expect(describeRetryResult({ ...all, retried: 690, skipped: 10 })).toEqual({
      tone: 'success',
      title: 'Retried 690 of 700 jobs',
      description: '10 jobs skipped: retried, removed, or failed again since the list was loaded.',
    })
  })

  it('warns when a part was not retried', () => {
    expect(
      describeRetryResult({ ...all, retried: 600, failed: 24, unconfirmed: 1, remaining: 75 })
    ).toEqual({
      tone: 'warning',
      title: 'Retried 600 of 700 jobs',
      description:
        '24 jobs could not be retried. 1 job may have been retried: Redis did not confirm it. 75 jobs not attempted. Retry the group again to continue.',
    })
  })

  it('never calls it a success when no job was retried', () => {
    const none = { ...all, retried: 0 }
    expect(describeRetryResult({ ...none, skipped: 700 })).toMatchObject({
      tone: 'warning',
      title: 'Nothing left to retry',
    })
    for (const rest of [{ failed: 700 }, { unconfirmed: 700 }, { remaining: 700 }]) {
      expect(describeRetryResult({ ...none, ...rest })).toMatchObject({
        tone: 'error',
        title: 'Retried 0 of 700 jobs',
      })
    }
  })
})

describe('splitLongReason', () => {
  it('leaves a short reason whole', () => {
    expect(splitLongReason('Order <n> not found')).toEqual(['Order <n> not found', null])
  })

  it('tells two reasons apart that differ at the end only', () => {
    const start = 'Invalid invocation in the worker. '.repeat(20)
    const [a, b] = ['column "a" is missing', 'column "b" is missing'].map((end) =>
      splitLongReason(start + end)
    )
    expect(a[0]).toBe(b[0])
    expect(a[1]).toMatch(/column "a" is missing$/)
    expect(b[1]).toMatch(/column "b" is missing$/)
  })
})
