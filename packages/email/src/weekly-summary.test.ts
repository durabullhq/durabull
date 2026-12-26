import { afterEach, describe, expect, it, mock } from 'bun:test'
import { env } from '@durabull/env'

const send = mock()
mock.module('resend', () => ({
  Resend: class {
    emails = { send }
  },
}))

const { renderWeeklySummaryEmail, sendWeeklySummaryEmail } = await import('./index')
const { formatDuration, formatRate } = await import('./templates/weekly-summary')
;(env as { RESEND_API_KEY?: string }).RESEND_API_KEY = 'test'

const props = {
  organizationName: '<script>alert(1)</script> & Co',
  week: 'December 14 – 20, 2026 (UTC)',
  shortPeriod: null,
  processed: { count: 12_345, atLeast: true },
  failureRate: 0.012,
  previousFailureRate: null,
  nothingFinished: false,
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
  afterEach(() => send.mockReset())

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
    const known = { ...quiet, processed: { count: 5, atLeast: false }, failureRate: 0 }
    expect((await renderWeeklySummaryEmail(known)).text).toContain('No failed jobs.')
  })

  it('carries the headers for one-click unsubscribing', async () => {
    send.mockResolvedValueOnce({ data: { id: '1' }, error: null })
    expect(await sendWeeklySummaryEmail(message)).toBe('sent')
    expect(send.mock.calls[0]?.[0]).toMatchObject({
      to: 'a@example.com',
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
      for (const [name, outcome] of [
        ['rate_limit_exceeded', 'rate_limited'],
        ['daily_quota_exceeded', 'quota_exceeded'],
        ['monthly_quota_exceeded', 'quota_exceeded'],
        ['application_error', 'failed'],
      ] as const) {
        send.mockResolvedValueOnce({ data: null, error: { name, message: 'a@example.com' } })
        expect(await sendWeeklySummaryEmail(message)).toBe(outcome)
      }
      send.mockRejectedValueOnce(new Error('a@example.com'))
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
