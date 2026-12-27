import type { Meta, StoryObj } from '@storybook/react-vite'
import { FailedJobGroups } from '@/components/failed-job-groups'
import { Panel } from '@/components/ui/section'

const meta = {
  title: 'Web Components/Failed Job Groups',
  component: FailedJobGroups,
  args: { orgSlug: 'acme', connectionId: 'demo-redis', queueName: 'email:receipts' },
  render: (args) => (
    <Panel>
      <FailedJobGroups {...args} />
    </Panel>
  ),
} satisfies Meta<typeof FailedJobGroups>
export default meta
type Story = StoryObj<typeof meta>
export const Default: Story = {}
export const QueuePaused: Story = { args: { isPaused: true } }
export const FreePlan: Story = { parameters: { billingScenario: 'free-at-limit' } }
export const Empty: Story = { parameters: { fixtureState: 'empty' } }
export const Loading: Story = { parameters: { fixtureState: 'loading' } }
export const Unavailable: Story = { parameters: { fixtureState: 'error' } }
