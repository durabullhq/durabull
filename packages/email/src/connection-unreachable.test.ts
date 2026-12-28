import { afterAll, beforeEach, describe, expect, it, mock } from 'bun:test'
import { env } from '@durabull/env'
import { sendConnectionUnreachableEmail } from './index'

;(env as { RESEND_API_KEY?: string }).RESEND_API_KEY = 'test'
const originalFetch = globalThis.fetch
const request = mock((_url: string, _init: RequestInit) => Promise.resolve(new Response('{}')))

const connection = {
  name: '<b>Main</b>',
  environment: 'production',
  since: new Date('2026-12-01T09:30:00Z'),
}
const message = {
  to: ['a@example.com', 'b@example.com'],
  organizationName: 'Acme',
  connections: [connection],
  suspendsAt: new Date('2026-12-09T09:30:00Z'),
  suspendAfterDays: 7,
  settingsUrl: 'https://app.example/acme/settings/connections',
}

describe('unreachable connection email', () => {
  beforeEach(() => {
    request.mockClear()
    globalThis.fetch = request as unknown as typeof fetch
  })
  afterAll(() => {
    globalThis.fetch = originalFetch
  })

  it('names the connection and the day it will be suspended', async () => {
    expect(await sendConnectionUnreachableEmail(message)).toBe('sent')
    const body = JSON.parse(String(request.mock.calls[0][1].body))
    expect(body.to).toEqual(message.to)
    expect(body.subject).toBe('Durabull cannot reach "<b>Main</b>"')
    expect(body.html).not.toContain('<b>Main')
    const text = body.text.replace(/\s+/g, ' ')
    expect(text).toContain('suspend this connection in 7 days, on December 9, 2026')
    expect(text).toContain('unreachable since December 1, 2026')
    expect(text).toContain(message.settingsUrl)
  })

  it('puts several connections into one email', async () => {
    await sendConnectionUnreachableEmail({
      ...message,
      connections: [connection, { ...connection, name: 'Other' }],
    })
    const body = JSON.parse(String(request.mock.calls[0][1].body))
    expect(body.subject).toBe('Durabull cannot reach 2 of your connections')
    expect(body.text).toContain('Other')
  })

  it('tells a full quota from other refusals', async () => {
    const log = console.error
    console.error = () => {}
    const refuse = (status: number, name: string) =>
      request.mockResolvedValueOnce(new Response(JSON.stringify({ name }), { status }))
    refuse(429, 'daily_quota_exceeded')
    expect(await sendConnectionUnreachableEmail(message)).toBe('quota_exceeded')
    refuse(422, 'validation_error')
    expect(await sendConnectionUnreachableEmail(message)).toBe('failed')
    console.error = log
  })
})
