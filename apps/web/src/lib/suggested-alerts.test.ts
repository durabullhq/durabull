import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  areSuggestedAlertsDismissed,
  buildSuggestedAlerts,
  setSuggestedAlertsDismissed,
} from '@/lib/suggested-alerts'

const NOTHING_MEASURED = {
  hasSchedules: null,
  mostWaiting: null,
  mostFailuresLastHour: null,
  mostFailuresTenMinutes: null,
  failuresEstimated: false,
  failuresUnclear: false,
}
type Facts = Parameters<typeof buildSuggestedAlerts>[0]

const keys = (facts: Partial<Facts> = {}) =>
  buildSuggestedAlerts({ ...NOTHING_MEASURED, ...facts }).map((suggestion) => suggestion.key)

function suggestionFor(key: string, facts: Partial<Facts>) {
  const found = buildSuggestedAlerts({ ...NOTHING_MEASURED, ...facts }).find(
    (suggestion) => suggestion.key === key
  )
  if (!found) throw new Error(`No suggestion ${key}`)
  return found
}

describe('buildSuggestedAlerts', () => {
  it('suggests missed schedules only for a connection with schedules', () => {
    expect(keys()).toEqual(['failure-spike', 'workers-gone', 'growing-backlog'])
    expect(keys({ hasSchedules: true })).toEqual([...keys(), 'missed-schedule'])
  })

  it('keeps the backlog limit above what waits now, and claims only what was measured', () => {
    const backlog = (mostWaiting: number | null) => {
      const suggestion = suggestionFor('growing-backlog', { mostWaiting })
      return { ...suggestion, limit: Number(suggestion.draft.backlogMinWaiting) }
    }
    expect(backlog(0).limit).toBe(1000)
    // Forty queues with 300 waiting each: the largest one counts, not their sum.
    expect(backlog(300).limit).toBe(1000)
    expect(backlog(1234)).toMatchObject({
      limit: 2500,
      condition: expect.stringContaining('2,500'),
      reason: expect.stringContaining('1,234'),
    })
    for (const waiting of [500, 999, 1000, 1001, 7_777, 999_999, 4_999_999]) {
      expect(backlog(waiting).limit).toBeGreaterThan(waiting)
      expect(backlog(waiting).unavailable).toBeUndefined()
    }
    expect(backlog(null)).toMatchObject({
      limit: 1000,
      reason: expect.stringContaining('could not be measured'),
    })
    expect(backlog(6_000_000).unavailable).toMatch(/6,000,000 .* 10,000,000/)
  })

  it('raises the failure limit for a connection where many failures are normal', () => {
    const failures = (mostFailuresLastHour: number | null) => {
      const suggestion = suggestionFor('failure-spike', { mostFailuresLastHour })
      return { ...suggestion, limit: Number(suggestion.draft.failureThresholdCount) }
    }
    expect(failures(null).limit).toBe(25)
    expect(failures(100).limit).toBe(25)
    // 2,000 jobs a minute of which 0.5% fail: 50 in five minutes on average.
    expect(failures(600)).toMatchObject({
      limit: 150,
      condition: expect.stringContaining('150'),
      reason: expect.stringContaining('600'),
    })
    expect(failures(null).reason).toContain('could not be measured')
    expect(failures(0).reason).not.toContain('could not be measured')
  })

  it('calls an estimated number of failures an estimate', () => {
    const { reason } = suggestionFor('failure-spike', {
      mostFailuresLastHour: 1000,
      failuresEstimated: true,
    })
    expect(reason).toContain('about 1,000')
    expect(reason).toContain('check the limit on the Rules page')
  })

  it('keeps the failure limit above bursts that are normal', () => {
    const { draft, reason } = suggestionFor('failure-spike', {
      mostFailuresLastHour: 200,
      mostFailuresTenMinutes: 100,
    })
    expect(draft.failureThresholdCount).toBe('150')
    expect(reason).toContain('the 100 jobs that failed within 10 minutes')
  })

  it('selects no rule with a limit that nothing was measured for', () => {
    const selected = (facts: Partial<Facts>) =>
      buildSuggestedAlerts({ ...NOTHING_MEASURED, ...facts })
        .filter((suggestion) => !suggestion.isUncertain)
        .map((suggestion) => suggestion.key)
    // More than 500 queues, or no answer in time. Missing workers and schedules need no limit.
    expect(selected({ hasSchedules: true })).toEqual(['workers-gone', 'missed-schedule'])
    expect(selected({ mostFailuresLastHour: 0 })).toEqual(['failure-spike', 'workers-gone'])
    expect(selected({ mostWaiting: 0 })).toEqual(['workers-gone', 'growing-backlog'])
    for (const key of ['failure-spike', 'growing-backlog']) {
      expect(suggestionFor(key, {}).reason).toMatch(
        /Not selected: .*could not be measured.*500 queues.*Rules page/
      )
    }
  })

  it('gives no other cause when Redis refused a permission', () => {
    for (const key of ['failure-spike', 'growing-backlog']) {
      const { reason } = suggestionFor(key, { problem: 'Not allowed to run ZCARD.' })
      expect(reason).toContain('could not be measured. If you turn it on')
      expect(reason).not.toMatch(/for example|500 queues/)
    }
  })

  it('says which queues are too quiet for the failure rule', () => {
    const reason = (facts: Partial<Facts>) => suggestionFor('failure-spike', facts).reason
    expect(reason({ mostFailuresLastHour: 0 })).toMatch(
      /fewer than about 300 jobs an hour.*failure rate rule with a small minimum sample/
    )
    // 150 in 5 minutes.
    expect(reason({ mostFailuresLastHour: 600, mostFailuresTenMinutes: 100 })).toContain(
      'fewer than about 1,800 jobs an hour'
    )
  })

  it('leaves the failure rule to the user when it is unclear what is normal', () => {
    const suggestion = suggestionFor('failure-spike', {
      mostFailuresLastHour: 100,
      mostFailuresTenMinutes: 100,
      failuresUnclear: true,
    })
    expect(suggestion).toMatchObject({
      isUncertain: true,
      reason: expect.stringMatching(/Not selected: .* Rules page/),
    })
    expect(suggestion.unavailable).toBeUndefined()
    expect(
      suggestionFor('failure-spike', { mostFailuresLastHour: 100 }).isUncertain
    ).toBeUndefined()
  })

  it('does not suggest a failure limit that the server refuses', () => {
    const at = (mostFailuresLastHour: number) =>
      suggestionFor('failure-spike', { mostFailuresLastHour })
    expect(at(40_000)).toMatchObject({ draft: { failureThresholdCount: '10000' } })
    expect(at(40_000).unavailable).toBeUndefined()
    expect(at(48_000).unavailable).toMatch(/48,000 .* 10,000/)
  })
})

describe('dismissal', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    localStorage.clear()
  })

  it('is remembered per connection', () => {
    setSuggestedAlertsDismissed('one', true)
    expect(areSuggestedAlertsDismissed('one')).toBe(true)
    expect(areSuggestedAlertsDismissed('two')).toBe(false)
    setSuggestedAlertsDismissed('one', false)
    expect(areSuggestedAlertsDismissed('one')).toBe(false)
  })

  it('holds until a reload when storage is unavailable', () => {
    const blocked = () => {
      throw new Error('blocked')
    }
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(blocked)
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(blocked)
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(blocked)
    setSuggestedAlertsDismissed('three', true)
    expect(areSuggestedAlertsDismissed('three')).toBe(true)
    setSuggestedAlertsDismissed('three', false)
    expect(areSuggestedAlertsDismissed('three')).toBe(false)
  })
})
