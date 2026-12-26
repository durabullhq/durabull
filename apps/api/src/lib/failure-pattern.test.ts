import { describe, expect, it } from 'bun:test'
import { toFailurePattern } from './failure-pattern'

describe('toFailurePattern', () => {
  const sameCause: Array<[string, string, string]> = [
    ['numbers', 'Order 8123 not found', 'Order 9 not found'],
    ['decimals and units', 'took 1.5s, limit 1000ms', 'took 12s, limit 30000ms'],
    [
      'UUIDs',
      'Job 550e8400-e29b-41d4-a716-446655440000 lost',
      'Job 6fa459ea-ee8a-3ca4-894e-db77e160355e lost',
    ],
    ['hex', 'Bad commit 3f2a9bc1 at 0x1f2e', 'Bad commit 99ab03de at 0xffee01'],
    [
      'prefixed ids',
      'No such customer: cus_9s6XKzkNRiz8i3',
      'No such customer: cus_L8f2XpQ0aZ4bT1',
    ],
    ['numbered names', 'user12345 is blocked', 'user98761234 is blocked'],
    ['quoted values', "User 'alice' does not exist", "User 'bob smith' does not exist"],
    ['emails', 'Mail to a.b@example.com bounced.', 'Mail to c@mail.example.org bounced.'],
    ['timestamps', 'Expired at 2026-01-02T03:04:05.678Z', 'Expired at 2025-12-31 23:59:59'],
    ['IP addresses', 'connect ECONNREFUSED 10.0.0.1:5432', 'connect ECONNREFUSED ::1:5432'],
    ['lists of any length', 'Missing ids [1, 2,3]', 'Missing ids [4]'],
    ['whitespace', 'Not\n  found', 'Not found '],
    [
      'URL ids, queries and credentials',
      'GET https://u:secret@api.example.com/v1/users/1?token=abc failed',
      'GET https://api.example.com/v1/users/22?x=y failed',
    ],
  ]
  for (const [name, a, b] of sameCause) {
    it(`groups the same cause whatever the ${name}`, () => {
      expect(toFailurePattern(a)).toBe(toFailurePattern(b))
    })
  }

  const otherCause: Array<[string, string, string]> = [
    ['HTTP status', 'Request failed with status code 404', 'Request failed with status code 500'],
    ['HTTP status first', '503 Service Unavailable', '504 Gateway Timeout'],
    ['bare HTTP status', 'Provider returned HTTP 429.', 'Provider returned HTTP 503.'],
    ['port', 'connect ECONNREFUSED 127.0.0.1:5432', 'connect ECONNREFUSED 127.0.0.1:6379'],
    ['IPv6 port', 'connect ECONNREFUSED ::1:5432', 'connect ECONNREFUSED ::1:6379'],
    ['host', 'getaddrinfo ENOTFOUND db.internal', 'getaddrinfo ENOTFOUND cache.internal'],
    ['URL host', 'GET https://a.example.com/x failed', 'GET https://b.example.com/x failed'],
    [
      'property',
      "Cannot read properties of undefined (reading 'email')",
      "Cannot read properties of undefined (reading 'name')",
    ],
    ['column', 'column "email" does not exist', 'column "age" does not exist'],
    ['module', "Cannot find module './a'", "Cannot find module './b'"],
    ['short error code', 'E11000 duplicate key', 'E11001 duplicate key'],
    ['database error code', 'ORA-00942: failed', 'ORA-01017: failed'],
    ['SQL error code', 'Error 1062: failed', 'Error 1045: failed'],
    ['JSON code', '{"code":"card_declined","id":"a"}', '{"code":"expired_card","id":"b"}'],
    ['JSON message', '{"message":"Card is declined"}', '{"message":"Card has expired"}'],
  ]
  for (const [name, a, b] of otherCause) {
    it(`keeps causes with another ${name} apart`, () => {
      expect(toFailurePattern(a)).not.toBe(toFailurePattern(b))
    })
  }

  it('does not take apostrophes for quotes', () => {
    expect(toFailurePattern("Can't open the users' file, isn't it there")).toBe(
      "Can't open the users' file, isn't it there"
    )
  })

  it('never keeps credentials or the query of a URL', () => {
    const pattern = toFailurePattern('POST redis://admin:hunter2@db.example.com:6379/0?key=s3cret')
    expect(pattern).toBe('POST redis://db.example.com:6379/<n>?<query>')
  })

  it('returns null without a reason', () => {
    for (const reason of [null, undefined, '', ' \n\t']) expect(toFailurePattern(reason)).toBeNull()
  })

  // A quadratic expression needs seconds for these; a linear one a few milliseconds.
  it('stays linear on hostile input', () => {
    const size = 200_000
    const units = [
      'a',
      '.',
      '"',
      "'a ",
      '1',
      '1,',
      '1 ',
      '1.',
      'a1',
      'a@',
      'a.',
      ' ',
      '://',
      '<n>,',
    ]
    units.push('abcdef12-', '2026-01-01 ', 'status ', '"a":', '\\"', 'http:')
    for (const unit of units) {
      const input = unit.repeat(size / unit.length)
      const start = performance.now()
      toFailurePattern(`${input}!`)
      expect(performance.now() - start, unit).toBeLessThan(2_000)
    }
  })
})
