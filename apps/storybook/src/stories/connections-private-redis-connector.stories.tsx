import type { Meta, StoryObj } from '@storybook/react-vite'
import { useState } from 'react'
import { fn } from 'storybook/test'
import { ConnectionUnavailable } from '@/components/connection-unavailable'
import { ConnectorDialog } from '@/components/connections/connector-dialog'
import { ConnectorDocsLink } from '@/components/connections/connector-docs-link'
import { ConnectorProgress } from '@/components/connections/connector-progress'
import { ConnectorSetup } from '@/components/connections/connector-setup'
import { ConnectorState } from '@/components/connections/connector-state'
import {
  type RedisNetwork,
  RedisNetworkChoice,
} from '@/components/connections/redis-network-choice'
import { OrganizationOnboarding } from '@/components/organization-onboarding'
import { ConnectionsSettingsPage } from '@/components/settings/connections-settings-page'
import { connectorTokenFixture } from '../fixtures/network'

// Not in the public catalog before the launch, see .storybook/main.ts.
const meta = {
  title: 'Web Components/Connections/Private Redis Connector',
  component: ConnectorSetup,
  args: { connectionId: 'demo-staging', token: connectorTokenFixture, onReady: fn() },
  decorators: [
    (Story) => (
      <div className="max-w-xl">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof ConnectorSetup>
export default meta
type Story = StoryObj<typeof meta>

export const Waiting: Story = { parameters: { connectorFixture: 'waiting' } }
export const Online: Story = { parameters: { connectorFixture: 'online' } }

const dialog: Story['render'] = () => (
  <ConnectorDialog
    connection={{ id: 'demo-staging', name: 'Staging' }}
    canManage
    onClose={() => {}}
  />
)
export const Failing: Story = { parameters: { connectorFixture: 'failing' }, render: dialog }
export const Offline: Story = { parameters: { connectorFixture: 'offline' }, render: dialog }
export const Revoked: Story = { parameters: { connectorFixture: 'revoked' }, render: dialog }

export const Progress: Story = {
  parameters: { connectorFixture: 'online' },
  render: () => <ConnectorProgress connectionId="demo-staging" />,
}
export const States: Story = {
  render: () => (
    <div className="space-y-3">
      {(['waiting', 'online', 'reconnecting', 'offline', 'revoked'] as const).map((state) => (
        <ConnectorState key={state} status={{ state, lastSeenAt: null, version: null }} />
      ))}
      <ConnectorDocsLink />
    </div>
  ),
}

export const NetworkChoice: Story = {
  render: () => {
    const [value, setValue] = useState<RedisNetwork>('private')
    return <RedisNetworkChoice value={value} onChange={setValue} />
  },
}

export const SettingsPage: Story = {
  parameters: { connectorFixture: 'online' },
  render: () => <ConnectionsSettingsPage />,
}
export const SettingsPageWaiting: Story = {
  ...SettingsPage,
  parameters: { connectorFixture: 'waiting' },
}
export const Onboarding: Story = {
  parameters: { connectorFixture: 'waiting' },
  render: () => (
    <OrganizationOnboarding orgSlug="acme" organizationName="Acme Operations" onSkip={fn()} />
  ),
}

export const Unavailable: Story = {
  render: () => (
    <ConnectionUnavailable
      orgSlug="acme"
      connectionId="demo-staging"
      connectionName="Staging"
      reason="connector"
      connector={{
        state: 'offline',
        lastSeenAt: new Date(Date.now() - 12 * 60_000).toISOString(),
      }}
      showRulesLink={false}
      canManageConnection
    />
  ),
}
