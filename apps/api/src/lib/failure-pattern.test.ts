import { describe, expect, it } from 'bun:test'
import { toFailurePattern } from './failure-pattern'

const UUID_A = 'a50e8400-e29b-41d4-a716-446655440000'
const UUID_B = 'bfa459ea-ee8a-3ca4-894e-db77e160355e'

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
    ['quoted ids', "No customer 'cus_9s6XKzkNRiz8i3'", "No customer 'cus_L8f2XpQ0aZ4bT1'"],
    ['quoted emails', 'dup key: { email: "a@x.com" }', 'dup key: { email: "b@y.org" }'],
    ['nanoids', 'Lost V1StGXR8_Z5jdHi6B-myT', 'Lost 3kTMd92_Qw7xLp-0sBnZa'],
    ['base64', 'Bad digest q83vEjRWeJCrze8=', 'Bad digest AAECAwQFBgc1CQ=='],
    ['ids in a path', 'GET /v1/users/404 failed', 'GET /v1/users/12 failed'],
    [
      'lists in a URL query',
      'GET https://api.example.com/x?tags=red,blue;b[]=1 failed',
      'GET https://api.example.com/x?tags=green,red;b[]=2 failed',
    ],
    ['UUID after "argument"', `Bad argument "${UUID_A}"`, `Bad argument "${UUID_B}"`],
    ['near port', 'ended (10.0.0.2:52344)', 'ended (10.0.0.9:61002)'],
    ['emails', 'Mail to a.b@example.com bounced.', 'Mail to c@mail.example.org bounced.'],
    ['timestamps', 'Expired at 2026-01-02T03:04:05.678Z', 'Expired at 2025-12-31 23:59:59'],
    ['IP addresses', 'Too many logins from 10.0.0.1', 'Too many logins from 192.168.7.20'],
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

  /** Messages of real libraries. Within a list every two are different causes. */
  const realWorld: Record<string, string[]> = {
    'HTTP clients': [
      'Request failed: 401',
      'Request failed: 503',
      'Request failed with status code 302',
      'Request failed with status code 304',
      'Upload failed (403)',
      'Upload failed (500)',
      'Got 401 from Stripe',
      'Got 429 from Stripe',
      '[401] from upstream',
      '[502] from upstream',
      'GET /v1/charges 402',
      'GET /v1/charges 500',
      'HTTP error! status: 404',
      'HTTP error! status: 410',
      'HTTP/1.1 500',
      'HTTP/1.1 502',
      '{"statusCode":301}',
      '{"statusCode":308}',
      'timeout of 5000ms exceeded',
      'socket hang up',
      'fetch failed',
      'read ECONNRESET',
    ],
    'Node.js': [
      'connect ECONNREFUSED redis:6379',
      'connect ECONNREFUSED redis:6380',
      'connect ECONNREFUSED 10.0.0.1:5432',
      'connect ECONNREFUSED 10.0.0.2:5432',
      'getaddrinfo ENOTFOUND node12345.example.com',
      'getaddrinfo ENOTFOUND node98765.example.com',
      'getaddrinfo ENOTFOUND node-2026-01-01.example.com',
      'getaddrinfo ENOTFOUND node-2026-01-02.example.com',
      "Cannot find module './user12345'",
      "Cannot find module './user98765'",
      "Cannot find module '/app/jobs/user12345'",
      "Cannot find module '/app/jobs/user98765'",
      "ENOENT: no such file or directory, open '/etc/a.json'",
      "ENOENT: no such file or directory, open '/etc/b.json'",
      "EACCES: permission denied, open '/etc/a.json'",
      "Cannot read properties of undefined (reading 'field1234')",
      "Cannot read properties of undefined (reading 'field9876')",
      "Cannot read properties of undefined (reading 'field12345')",
      "Cannot read properties of undefined (reading 'field98765')",
      'Command failed with exit code 1',
      'Command failed with exit code 137',
      "Missing 'STRIPE_KEY'",
      "Missing 'DB_URL'",
      "caused by 'ECONNREFUSED'",
      "caused by 'CERT_HAS_EXPIRED'",
    ],
    URLs: [
      'GET https://node12345.example.com/ failed',
      'GET https://node98765.example.com/ failed',
      'GET http://10.0.0.1:8080/ failed',
      'GET http://10.0.0.2:8080/ failed',
      'GET http://[2001:db8::2]:8080/x failed',
      'GET http://[2001:db8::3]:8080/x failed',
      'GET http://[2001:db8::2]:8081/x failed',
      'GET https://node-2026-01-01.example.com/x failed',
      'GET https://node-2026-01-02.example.com/x failed',
      `GET https://${UUID_A}.example.com/x failed`,
      `GET https://${UUID_B}.example.com/x failed`,
      'GET https://api.example.com/x?a=1,2: 401',
      'GET https://api.example.com/x?a=3,4: 503',
      '(https://api.example.com/x?a=1): refused',
      '(https://api.example.com/x?a=2): timed out',
      'mongodb://db1:27017,db2:27017/app failed',
      'mongodb://db1:27017,db2:27018/app failed',
      'No answer from redis://cache:6379/0',
      'No answer from redis://cache:6380/0',
    ],
    PostgreSQL: [
      'SQLSTATE[23505]',
      'SQLSTATE[42703]',
      'SQLSTATE[42P01]',
      'Database operation failed {"code":"23505"}',
      'Database operation failed {"code":"23503"}',
      'Database operation failed {"code": "42P01"}',
      'duplicate key value violates unique constraint "users_email_key"',
      'duplicate key value violates unique constraint "users_phone_key"',
      'relation "events_2026" does not exist',
      'relation "events_2027" does not exist',
      'relation "events_2026-01-01" does not exist',
      'relation "events_2026-01-02" does not exist',
      `relation "tmp_${UUID_A}" does not exist`,
      `relation "tmp_${UUID_B}" does not exist`,
      'null value in column "email" of relation "users" violates not-null constraint',
      'null value in column "phone" of relation "users" violates not-null constraint',
    ],
    'MySQL, Oracle and PDO': [
      'SQLSTATE[HY000] [2002] Failed',
      'SQLSTATE[HY000] [1045] Failed',
      '#1062 - Failed',
      '#1064 - Failed',
      'ERROR 1045 (28000): Failed',
      'ERROR 1045 (42000): Failed',
      'ORA-12154: Failed',
      'ORA-12541: Failed',
    ],
    Prisma: [
      'Unique constraint failed on the fields: (`email`)',
      'Unique constraint failed on the fields: (`phone`)',
      'Error code: P1001',
      'Error code: P2024',
      "Can't reach database server at `db-1.example.com:5432`",
      "Can't reach database server at `db-2.example.com:5432`",
    ],
    MongoDB: [
      'E11000 duplicate key error collection: app.users index: email_1 dup key: { email: "a@x.com" }',
      'E11000 duplicate key error collection: app.users index: phone_1 dup key: { phone: "1" }',
      'Server selection timed out after 30000 ms',
      'connection 5 to 10.0.0.1:27017 closed',
      'connection 5 to 10.0.0.1:27018 closed',
    ],
    'Redis and BullMQ': [
      'Redis connection to redis:6379 failed',
      'Redis connection to redis:6380 failed',
      "READONLY You can't write against a read only replica.",
      'WRONGTYPE Operation against a key holding the wrong kind of value',
      'job stalled more than allowable limit',
      'Missing lock for job 12. moveToFinished',
    ],
    Payments: [
      'Charge failed {"result":"declined"}',
      'Charge failed {"result":"fraud"}',
      'Charge failed {"decline_code":"insufficient_funds"}',
      'Charge failed {"decline_code":"lost_card"}',
      'Your card was declined.',
      'Your card has expired.',
    ],
    'Codes of other services': [
      '(#190) Failed',
      '(#200) Failed',
      'Error code 100001',
      'Error code 100002',
      'AADSTS50011: Failed',
      'AADSTS70002: Failed',
      'ERR10001 Failed',
      'ERR10002 Failed',
      'HRESULT: 0x80070005',
      'HRESULT: 0x80004005',
      'Failed (0x80131904)',
      'Failed (0xC0000005)',
      '[WinError 10060] Failed',
      '[WinError 10061] Failed',
      '[Errno 111] Failed',
      '[Errno 113] Failed',
      '550 5.1.1 Failed',
      '550 5.7.1 Failed',
      'No capacity in us-east-1',
      'No capacity in us-east-2',
      'The specified bucket does not exist',
      'The specified key does not exist.',
    ],
    'Zod and Joi': [
      '"email" is required',
      '"password" is required',
      '"password" is not allowed to be empty',
      '[{"code":"invalid_type","expected":"string","path":["email"],"message":"Required"}]',
      '[{"code":"invalid_type","expected":"string","path":["phone"],"message":"Required"}]',
      '[{"code":"invalid_type","expected":"number","path":["phone"],"message":"Required"}]',
    ],
  }
  for (const [name, messages] of Object.entries(realWorld)) {
    it(`keeps the causes of ${name} apart`, () => {
      const seen = new Map<string | null, string>()
      for (const message of messages) {
        const pattern = toFailurePattern(message)
        expect(seen.get(pattern), message).toBeUndefined()
        seen.set(pattern, message)
      }
    })
  }

  it('masks only what differs in the messages of real libraries', () => {
    const patterns: Array<[string, string]> = [
      ['timeout of 5000ms exceeded', 'timeout of <n>ms exceeded'],
      ['Missing lock for job 81234. moveToFinished', 'Missing lock for job <n>. moveToFinished'],
      ['MOVED 3999 127.0.0.1:6381', 'MOVED <n> <ip>:6381'],
      [
        'Access Denied (Status Code: 403; Request ID: 4QX2M9ZK7TB1C5DE)',
        'Access Denied (Status Code: 403; Request ID: <id>)',
      ],
      [
        "Unexpected token '<' in JSON at position 1289",
        "Unexpected token '<' in JSON at position <n>",
      ],
      [
        'Unique constraint failed at /app/src/users.ts:120:34',
        'Unique constraint failed at /app/src/users.ts:120:<n>',
      ],
      ['{"path":["items",3,"price"]}', '{"path":["items",<n>,"price"]}'],
      ['Report 8123 took 1.500 s', 'Report <n> took <n> s'],
    ]
    for (const [reason, pattern] of patterns) expect(toFailurePattern(reason)).toBe(pattern)
  })

  it('does not take apostrophes for quotes', () => {
    expect(toFailurePattern("Can't open the users' file, isn't it there")).toBe(
      "Can't open the users' file, isn't it there"
    )
  })

  it('never keeps credentials or the query of a URL', () => {
    const pattern = toFailurePattern('POST redis://admin:hunter2@db.example.com:6379/0?key=s3cret')
    expect(pattern).toBe('POST redis://db.example.com:6379/<n>?<query>')
    expect(toFailurePattern('Lost redis://admin:h,"t@10.0.0.1:6379')).not.toContain('admin')
  })

  it('returns null without a reason', () => {
    for (const reason of [null, undefined, '', ' \n\t']) expect(toFailurePattern(reason)).toBeNull()
  })

  // Seeded, so that a failure can be repeated.
  it('separates random causes and joins random ids', () => {
    let seed = 20_261_226
    const below = (n: number) => {
      seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0
      return Math.floor((seed / 2 ** 32) * n)
    }
    const pick = <T>(items: T[]) => items[below(items.length)]
    const digits = (n: number) => String(below(9 * 10 ** (n - 1)) + 10 ** (n - 1))
    const hex = (n: number) =>
      Array.from({ length: n }, (_, i) => pick([...(i === 0 ? 'abcdef' : '0123456789')])).join('')
    const uuid = () => [8, 4, 4, 4, 12].map(hex).join('-')
    const date = () => `20${digits(2)}-0${below(9) + 1}-1${below(10)}`
    // One of these makes up a cause.
    const name = () => `${pick(['user', 'node_', 'a-', 'Tmp'])}${pick([digits(5), date(), hex(9)])}`
    const host = () =>
      pick([
        `${name().replace('_', '-').toLowerCase()}.example.com`,
        `10.${below(256)}.${below(256)}.${below(256)}`,
        `[2001:db8::${hex(4)}]`,
      ]) + pick(['', `:${digits(4)}`])
    const status = () => String(400 + below(200))
    const causes: Array<[make: () => string, text: (cause: string, id: string) => string]> = [
      [host, (c, id) => `GET https://${c}/v1/users/${id}?a=${id},${id};b[]=${id} failed`],
      [host, (c, id) => `Job ${id}: connect ECONNREFUSED ${c}`],
      [name, (c, id) => `Job ${id}: Cannot find module './lib/${c}'`],
      [name, (c, id) => `relation "${c}" does not exist (request ${id})`],
      [status, (c, id) => `POST https://u:${id}@api.example.com/x/${id}?k=${id}: ${c}`],
      [() => digits(5), (c, id) => `Order ${id} failed: {"code": "${c}", "id": "${id}"}`],
    ]
    const id = () => pick([digits(7), uuid(), hex(12), `${date()}T10:11:12.123Z`])

    for (const [make, text] of causes) {
      const byPattern = new Map<string | null, string>()
      for (const cause of new Set(Array.from({ length: 400 }, make))) {
        const patterns = new Set(
          Array.from({ length: 4 }, () => toFailurePattern(text(cause, id())))
        )
        // Each kind of id has its own placeholder.
        for (const pattern of patterns) {
          expect(byPattern.get(pattern) ?? cause, String(pattern)).toBe(cause)
          byPattern.set(pattern, cause)
        }
        for (const make of [() => digits(7), uuid, () => hex(12)]) {
          expect(toFailurePattern(text(cause, make()))).toBe(toFailurePattern(text(cause, make())))
        }
      }
    }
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
    units.push(
      'abcdef12-',
      '2026-01-01 ',
      'status ',
      '"a":',
      '\\"',
      'http:',
      '-',
      'aA1',
      'aA1_',
      '/',
      'code ',
      'a://',
      'a://b?',
      '?,',
      'a://[',
      "field '",
      'EPIPE ',
      '\\',
      '1/'
    )
    for (const unit of units) {
      const input = unit.repeat(size / unit.length)
      const start = performance.now()
      toFailurePattern(`${input}!`)
      expect(performance.now() - start, unit).toBeLessThan(2_000)
    }
  })
})
