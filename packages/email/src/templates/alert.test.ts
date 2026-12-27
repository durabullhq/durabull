import { describe, expect, it } from 'bun:test'
import { render } from '@react-email/components'
import { AlertEmail } from './alert'

describe('AlertEmail', () => {
  it('leaves lists of details to the summary instead of printing raw data', async () => {
    const html = await render(
      AlertEmail({
        alertRuleName: 'Missed scheduled job',
        queueName: 'reports',
        connectionName: 'Production',
        summary: 'Scheduled job "nightly" in reports has not started, and 1 more',
        firedAt: new Date('2026-03-24T10:00:00.000Z'),
        context: {
          missedSchedules: 2,
          schedules: [{ id: 'listed-only', dueAt: '2026-03-24T09:00:00.000Z', state: 'waiting' }],
          announcement: { follow: ['remembered-only'] },
        },
        dashboardUrl: 'https://durabull.test/incident',
        muteUrl: 'https://durabull.test/mute',
      })
    )
    expect(html).toContain('and 1 more')
    expect(html).toContain('missedSchedules')
    expect(html).not.toMatch(/listed-only|remembered-only|object Object/)
  })
})
