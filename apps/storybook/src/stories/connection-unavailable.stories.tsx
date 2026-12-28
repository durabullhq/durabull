import type { Meta, StoryObj } from '@storybook/react-vite'
import { ConnectionUnavailable } from '@/components/connection-unavailable'

const meta = {
  title: 'Web Components/Connection Unavailable',
  component: ConnectionUnavailable,
  args: {
    orgSlug: 'acme',
    connectionId: 'demo-staging',
    connectionName: 'Staging',
    reason: 'paused',
    showRulesLink: true,
    canManageConnection: true,
  },
  parameters: { billingScenario: 'paused' },
} satisfies Meta<typeof ConnectionUnavailable>
export default meta
type Story = StoryObj<typeof meta>
export const PausedByPlan: Story = {}
export const Disabled: Story = { args: { reason: 'disabled' } }
export const DisabledForMember: Story = {
  args: { reason: 'disabled', canManageConnection: false },
}

const outage = { since: '2026-12-01T12:00:00Z', suspendsAt: null, suspendedAt: null }
export const Suspended: Story = {
  args: { reason: 'unreachable', outage: { ...outage, suspendedAt: '2026-12-09T12:00:00Z' } },
}
export const SuspendedForMember: Story = {
  args: { ...Suspended.args, canManageConnection: false },
}
export const SuspendedSoon: Story = {
  args: {
    reason: 'unreachable',
    showRulesLink: false,
    outage: { ...outage, suspendsAt: '2026-12-09T12:00:00Z' },
  },
}
