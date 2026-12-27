import { afterAll, beforeEach, describe, expect, it, mock } from 'bun:test'
import { env } from '@durabull/env'

const { renderWeeklySummaryEmail, sendWeeklySummaryEmail } = await import('./index')
const { formatDuration, formatRate } = await import('./templates/weekly-summary')
;(env as { RESEND_API_KEY?: string }).RESEND_API_KEY = 'test'

const originalFetch = globalThis.fetch
const request = mock((_url: string, _init: RequestInit) => Promise.resolve(new Response('{}')))
const answer = (status: number, body: string) =>
  request.mockResolvedValueOnce(new Response(body, { status }))

const props = {
  organizationName: '<script>alert(1)</script> & Co',
  week: 'December 14 – 20, 2026 (UTC)',
  shortPeriod: null,
  processed: { count: 12_345, atLeast: true },
  failureRate: 0.012,
  previousFailureRate: null,
  nothingFinished: false,
  nothingRead: false,
  worstQueues: [
    {
      name: '<img src=x onerror=alert(1)>',
      connectionName: '"quoted"',
      url: 'https://app.example/queue',
      failed: 3,
      failureRate: null,
    },
  ],
  longestWait: { state: 'unknown' as const },
  incidents: { opened: 1, resolved: 0, open: 1 },
  notes: ['A note.'],
  analyticsUrl: 'https://app.example/analytics',
  incidentsUrl: 'https://app.example/alerts',
  settingsUrl: 'https://app.example/settings',
  unsubscribeUrl: 'https://app.example/api/email/unsubscribe?token=abc',
}
const message = { ...props, to: 'a@example.com', subject: 'Weekly' }

describe('weekly summary email', () => {
  beforeEach(() => {
    request.mockClear()
    globalThis.fetch = request as unknown as typeof fetch
  })
  afterAll(() => {
    globalThis.fetch = originalFetch
  })

  it('escapes names and says what is not known', async () => {
    const { html, text } = await renderWeeklySummaryEmail(props)
    expect(html).not.toContain('<script>')
    expect(html).not.toContain('<img')
    for (const part of [
      'at least 12,345',
      '1.2% (week before: not known)',
      'at least 3 failed',
      'Longest wait: not known',
      'A note.',
      props.unsubscribeUrl,
      props.settingsUrl,
    ]) {
      expect(text).toContain(part)
    }
    expect(text).not.toMatch(/\b0%/)
  })

  it('does not call missing counts healthy', async () => {
    const quiet = { ...props, worstQueues: [], processed: null, failureRate: null }
    expect((await renderWeeklySummaryEmail(quiet)).text).toContain('not all were counted')
    const unread = (await renderWeeklySummaryEmail({ ...quiet, nothingRead: true })).text
    expect(unread).toContain('Not known.')
    expect(unread).not.toContain('No failed jobs')
    const known = { ...quiet, processed: { count: 5, atLeast: false }, failureRate: 0 }
    expect((await renderWeeklySummaryEmail(known)).text).toContain('No failed jobs.')
  })

  it('carries the headers for one-click unsubscribing', async () => {
    answer(200, '{"id":"1"}')
    expect(await sendWeeklySummaryEmail(message)).toBe('sent')
    expect(request).toHaveBeenCalledTimes(1)
    const [url, init] = request.mock.calls[0] ?? []
    expect(url).toBe('https://api.resend.com/emails')
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer test')
    expect(JSON.parse(String(init?.body))).toMatchObject({
      to: 'a@example.com',
      subject: 'Weekly',
      headers: {
        'List-Unsubscribe': `<${props.unsubscribeUrl}>`,
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      },
    })
  })

  it('tells refusals that sent nothing from unclear ones, without logging the address', async () => {
    const log = mock()
    const original = console.error
    console.error = log
    try {
      const named = (name: string) => JSON.stringify({ name, message: 'a@example.com' })
      for (const [status, body, outcome] of [
        [429, named('rate_limit_exceeded'), 'rate_limited'],
        [429, named('daily_quota_exceeded'), 'quota_exceeded'],
        [429, named('monthly_quota_exceeded'), 'quota_exceeded'],
        // From a proxy in front of the provider.
        [429, '<html>Too many requests</html>', 'rate_limited'],
        [429, '', 'rate_limited'],
        [429, 'null', 'rate_limited'],
        [500, named('application_error'), 'failed'],
        [502, '<html>Bad gateway a@example.com</html>', 'failed'],
        [422, named('a@example.com'), 'failed'],
      ] as const) {
        answer(status, body)
        expect(await sendWeeklySummaryEmail(message)).toBe(outcome)
      }
      request.mockRejectedValueOnce(new Error('a@example.com'))
      expect(await sendWeeklySummaryEmail(message)).toBe('failed')
    } finally {
      console.error = original
    }
    expect(JSON.stringify(log.mock.calls)).not.toContain('a@example.com')
  })

  it('never rounds to zero or to everything', () => {
    expect([0, 0.00001, 0.0042, 0.031, 0.2, 0.9999, 1].map(formatRate)).toEqual([
      '0%',
      '<0.01%',
      '0.42%',
      '3.1%',
      '20%',
      '>99.9%',
      '100%',
    ])
    expect([5, 90, 3_600, 11_520, 200_000, 172_800].map(formatDuration)).toEqual([
      '5 s',
      '1 min',
      '1 h',
      '3 h 12 min',
      '2 d 7 h',
      '2 d',
    ])
  })
})
