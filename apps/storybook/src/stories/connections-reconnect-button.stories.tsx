import type { Meta, StoryObj } from '@storybook/react-vite'
import { ReconnectButton } from '@/components/connections/reconnect-button'

const meta = {
  title: 'Web Components/Connections/Reconnect Button',
  component: ReconnectButton,
  args: { connectionId: 'demo-staging', connectionName: 'Staging' },
} satisfies Meta<typeof ReconnectButton>
export default meta
type Story = StoryObj<typeof meta>
export const Default: Story = {}
