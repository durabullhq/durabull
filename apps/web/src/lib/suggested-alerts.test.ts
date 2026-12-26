import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  areSuggestedAlertsDismissed,
  buildSuggestedAlerts,
  busiestQueueWaiting,
  setSuggestedAlertsDismissed,
} from '@/lib/suggested-alerts'

const keys = (options: Parameters<typeof buildSuggestedAlerts>[0]) =>
  buildSuggestedAlerts(options).map((suggestion) => suggestion.key)

function backlog(busiestWaiting?: number) {
  const suggestion = buildSuggestedAlerts({ hasSchedules: false, busiestWaiting }).find(
    ({ key }) => key === 'growing-backlog'
  )
  if (!suggestion) throw new Error('No backlog suggestion')
  return { ...suggestion, threshold: Number(suggestion.draft.backlogMinWaiting) }
}

describe('buildSuggestedAlerts', () => {
  it('suggests missed schedules only for a connection with schedules', () => {
    expect(keys({ hasSchedules: false })).toEqual([
      'failure-spike',
      'workers-gone',
      'growing-backlog',
    ])
    expect(keys({ hasSchedules: true })).toEqual([
      'failure-spike',
      'workers-gone',
      'growing-backlog',
      'missed-schedule',
    ])
  })

  it('keeps the backlog template unless the queues already hold more', () => {
    const standard = backlog().threshold
    expect(backlog(0).threshold).toBe(standard)
    expect(backlog(standard / 2).threshold).toBe(standard)
    expect(backlog(1234)).toMatchObject({
      threshold: 2500,
      condition: expect.stringContaining('2,500'),
      reason: expect.stringContaining('1,234'),
    })
    expect(backlog(1e12).threshold).toBe(10_000_000)
  })
})

describe('busiestQueueWaiting', () => {
  const counts = (waiting: number, prioritized = 0) => ({ waiting, prioritized })

  it('counts prioritized jobs and allows for queues that are not on the page', () => {
    const queues = [{ jobCounts: counts(5, 10) }, { jobCounts: counts(3) }]
    expect(busiestQueueWaiting({ queues, totalJobCounts: counts(8, 10) })).toBe(15)
    expect(busiestQueueWaiting({ queues, totalJobCounts: counts(408, 10) })).toBe(400)
    expect(busiestQueueWaiting({ queues: [], totalJobCounts: counts(0) })).toBe(0)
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
