import type { Meta, StoryObj } from '@storybook/react-vite'
import { LiveDemoAgentDialog, LiveDemoBanner, LiveDemoStart } from '@/components/live-demo'

const demo = {
  endsAt: Date.now() + 95 * 60_000,
  idleMinutes: 30,
  appUrl: 'https://app.example.com',
}

const meta = {
  title: 'Web Components/Live Demo',
  component: LiveDemoBanner,
  args: { demo },
} satisfies Meta<typeof LiveDemoBanner>
export default meta
type Story = StoryObj<typeof meta>
export const Banner: Story = {}
export const Start: Story = {
  parameters: { layout: 'fullscreen' },
  render: () => <LiveDemoStart demo={demo} ended={false} />,
}
export const Ended: Story = {
  parameters: { layout: 'fullscreen' },
  render: () => <LiveDemoStart demo={demo} ended />,
}
export const ConnectAgent: Story = {
  render: () => (
    <LiveDemoAgentDialog
      open
      onOpenChange={() => {}}
      agent={{ url: 'https://demo.example.com/mcp', token: 'dbsa_example' }}
    />
  ),
}
