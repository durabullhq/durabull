import type { Meta, StoryObj } from '@storybook/react-vite'
import { useState } from 'react'
import { fn } from 'storybook/test'
import {
  ConnectorDialog,
  ConnectorSetup,
  type RedisNetwork,
  RedisNetworkChoice,
} from '@/components/connections/private-redis-connector'
import { connectorTokenFixture } from '../fixtures/network'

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
export const Offline: Story = { parameters: { connectorFixture: 'offline' }, render: dialog }
export const Revoked: Story = { parameters: { connectorFixture: 'revoked' }, render: dialog }

export const NetworkChoice: Story = {
  render: () => {
    const [value, setValue] = useState<RedisNetwork>('private')
    return <RedisNetworkChoice value={value} onChange={setValue} />
  },
}
