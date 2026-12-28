import { describe, expect, it } from 'bun:test'
import { posthogCookieName, readPosthogVisitor } from './visitor'

const cookie = (value: unknown) => JSON.stringify(value)
const anonymous = {
  distinct_id: '0190-visitor',
  $sesid: [1_798_000_000_000, '0190-session', 1_798_000_000_000],
}

describe('the PostHog cookie', () => {
  it('has the name posthog-js gives it', () => {
    expect(posthogCookieName('phc_example')).toBe('ph_phc_example_posthog')
    expect(posthogCookieName('a+b/c=')).toBe('ph_aPLbSLcEQ_posthog')
  })

  it('says who this browser is and which session it is in', () => {
    expect(readPosthogVisitor(cookie(anonymous))).toEqual({
      distinctId: '0190-visitor',
      sessionId: '0190-session',
    })
    expect(readPosthogVisitor(cookie({ distinct_id: 'user_1' }))).toEqual({
      distinctId: 'user_1',
      sessionId: null,
    })
  })

  it.each([
    ['nothing', undefined],
    ['an empty one', ''],
    ['no JSON', '{'],
    ['null', 'null'],
    ['a list', '[]'],
    ['no id', cookie({ $sesid: [1, 'x', 1] })],
    ['an object as id', cookie({ distinct_id: { $ne: 1 } })],
    ['an endless id', cookie({ distinct_id: 'x'.repeat(201) })],
    ['line breaks', cookie({ distinct_id: 'x\ny' })],
  ])('is worth nothing with %s', (_what, value) => {
    expect(readPosthogVisitor(value)).toBeNull()
  })
})
