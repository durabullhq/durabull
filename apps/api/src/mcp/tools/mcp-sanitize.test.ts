import { describe, expect, it } from 'bun:test'

import { sanitizeAlertEventContext, sanitizeMcpOutput } from './mcp-sanitize'

describe('mcp-sanitize api helpers', () => {
  it('sanitizes alert event summaries without leaking redis URLs', () => {
    const { value, redactionCount } = sanitizeMcpOutput({
      summary: 'Worker failed connecting to redis://:secret@host:6379/0',
    })

    expect(JSON.stringify(value)).not.toContain('redis://')
    expect(redactionCount).toBeGreaterThan(0)
  })

  it('leaves out what the monitor remembers about its own messages', () => {
    const announcement = {
      at: 1,
      until: 1,
      recent: [[1, 'abcdefab']],
      extra: { since: 1, count: 0 },
    }
    expect(sanitizeAlertEventContext({ missedSchedules: 1, announcement })).toEqual({
      missedSchedules: 1,
    })
  })
})
