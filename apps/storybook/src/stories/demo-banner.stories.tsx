import type { Meta, StoryObj } from '@storybook/react-vite'
import { DemoBanner, DemoSettingsNotice } from '@/components/demo-banner'

const meta = {
  title: 'Web Components/Demo Banner',
  component: DemoBanner,
} satisfies Meta<typeof DemoBanner>
export default meta
type Story = StoryObj<typeof meta>
export const NewVisitor: Story = {}
export const SettingsNotice: Story = { render: () => <DemoSettingsNotice /> }
