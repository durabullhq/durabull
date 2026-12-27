import type { Meta, StoryObj } from '@storybook/react-vite'
import { OutboundAddresses } from '@/components/outbound-addresses'

const meta = {
  title: 'Web Components/Outbound Addresses',
  component: OutboundAddresses,
  decorators: [
    (Story) => (
      <div className="max-w-md">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof OutboundAddresses>
export default meta
type Story = StoryObj<typeof meta>
export const Default: Story = {}
