import type { Meta, StoryObj } from '@storybook/react-vite'
import { renderToStaticMarkup } from 'react-dom/server'
import { AlertEmail } from '../../../../packages/email/src/templates/alert'
import {
  ConnectionUnreachableEmail,
  type ConnectionUnreachableEmailProps,
} from '../../../../packages/email/src/templates/connection-unreachable'
import { InviteEmail } from '../../../../packages/email/src/templates/invite'
import {
  WeeklySummaryEmail,
  type WeeklySummaryEmailProps,
} from '../../../../packages/email/src/templates/weekly-summary'

const invitationRole = 'member'
const meta = { title: 'Email/Templates', parameters: { layout: 'fullscreen' } } satisfies Meta
export default meta
type Story = StoryObj<typeof meta>
export const Invitation: Story = {
  render: () => (
    <iframe
      title="Organization invitation email"
      sandbox=""
      style={{ width: '100%', height: 900, border: 0 }}
      srcDoc={renderToStaticMarkup(
        <InviteEmail
          recipientEmail="alex@example.com"
          inviterName="Sam Rivera"
          inviterEmail="sam@example.com"
          organizationName="Acme Operations"
          inviteLink="https://example.com/demo-invite"
          role={invitationRole}
          expiresAt={new Date('2026-10-15T12:00:00Z')}
        />
      )}
    />
  ),
}
export const Incident: Story = {
  render: () => (
    <iframe
      title="Queue alert email"
      sandbox=""
      style={{ width: '100%', height: 900, border: 0 }}
      srcDoc={renderToStaticMarkup(
        <AlertEmail
          alertRuleName="Receipt failures"
          queueName="email:receipts"
          connectionName="Production"
          summary="7 jobs failed within 5 minutes"
          firedAt={new Date('2026-10-08T12:00:00Z')}
          context={{ failed: 7, threshold: 5 }}
          dashboardUrl="https://example.com/demo-dashboard"
          muteUrl="https://example.com/demo-mute"
        />
      )}
    />
  ),
}

const weekly: WeeklySummaryEmailProps = {
  organizationName: 'Acme Operations',
  week: 'December 14 – 20, 2026 (UTC)',
  shortPeriod: null,
  processed: { count: 1_204_331, atLeast: false },
  failureRate: 0.0042,
  previousFailureRate: 0.0031,
  nothingFinished: false,
  nothingRead: false,
  worstQueues: [
    {
      name: 'email:receipts',
      connectionName: 'Production',
      url: 'https://example.com/demo-queue',
      failed: 3_120,
      failureRate: 0.031,
    },
    {
      name: 'webhooks',
      connectionName: 'Production',
      url: 'https://example.com/demo-queue-2',
      failed: 1_204,
      failureRate: null,
    },
  ],
  longestWait: {
    state: 'known',
    seconds: 11_520,
    name: 'image-resize',
    connectionName: 'Production',
    url: 'https://example.com/demo-queue-3',
  },
  incidents: { opened: 3, resolved: 2, open: 1 },
  notes: [],
  analyticsUrl: 'https://example.com/demo-analytics',
  incidentsUrl: 'https://example.com/demo-incidents',
  settingsUrl: 'https://example.com/demo-settings',
  unsubscribeUrl: 'https://example.com/demo-unsubscribe',
}

function weeklyStory(title: string, props: Partial<WeeklySummaryEmailProps> = {}, width = '100%') {
  return {
    render: () => (
      <iframe
        title={title}
        sandbox=""
        style={{ width, height: 1000, border: 0 }}
        srcDoc={renderToStaticMarkup(<WeeklySummaryEmail {...weekly} {...props} />)}
      />
    ),
  } satisfies Story
}

export const WeeklySummary: Story = weeklyStory('Weekly summary email')
/** Free keeps a day of history, and some finished jobs could not be counted. */
export const WeeklySummaryShort: Story = weeklyStory('Weekly summary email, 24 hours', {
  shortPeriod: 'in the last 24 hours',
  processed: null,
  failureRate: null,
  previousFailureRate: undefined,
  worstQueues: [],
  longestWait: { state: 'unknown' },
  incidents: { opened: 0, resolved: 0, open: 0 },
  notes: [
    'Queue history is kept for 24 hours on your plan, so the job numbers cover that time and not the whole week.',
    'Finished jobs of 2 queues could not be fully counted, so the failure rate leaves them out.',
  ],
})
export const WeeklySummaryNarrow: Story = weeklyStory(
  'Weekly summary email on a phone',
  {
    worstQueues: [
      {
        name: 'tenant-4711:nightly-export-with-a-very-long-queue-name-that-has-no-spaces',
        connectionName: 'Production EU West',
        url: 'https://example.com/demo-queue',
        failed: 12,
        failureRate: 0.00004,
      },
    ],
  },
  '320px'
)

const unreachable: ConnectionUnreachableEmailProps = {
  organizationName: 'Acme',
  connections: [
    { name: 'Production', environment: 'production', since: new Date('2026-12-01T09:30:00Z') },
  ],
  suspendsAt: new Date('2026-12-09T09:30:00Z'),
  suspendAfterDays: 7,
  settingsUrl: 'https://example.com/demo-settings',
}

function unreachableStory(title: string, props: Partial<ConnectionUnreachableEmailProps> = {}) {
  return {
    render: () => (
      <iframe
        title={title}
        sandbox=""
        style={{ width: '100%', height: 760, border: 0 }}
        srcDoc={renderToStaticMarkup(<ConnectionUnreachableEmail {...unreachable} {...props} />)}
      />
    ),
  } satisfies Story
}

export const ConnectionUnreachable: Story = unreachableStory('Unreachable connection email')
export const SeveralConnectionsUnreachable: Story = unreachableStory(
  'Unreachable connections email',
  {
    connections: [
      ...unreachable.connections,
      { name: 'Old staging', environment: 'staging', since: new Date('2026-11-30T18:05:00Z') },
    ],
  }
)
