import type { Meta, StoryObj } from '@storybook/react-vite'
import { DemoLink } from '@/components/demo-link'

const meta = {
  title: 'Web Components/Demo Link',
  component: DemoLink,
  args: { orgSlug: 'acme', placement: 'no_connection' },
} satisfies Meta<typeof DemoLink>
export default meta
type Story = StoryObj<typeof meta>
export const Default: Story = {}
