import type { Meta, StoryObj } from '@storybook/react-vite'
import { ScreenPreview } from '../screen-preview'

const meta = {
  title: 'Web Screens/Organization/Settings / Activity',
  component: ScreenPreview,
  args: { path: '/acme/settings/activity' },
  parameters: { layout: 'fullscreen', billingScenario: 'business' },
  tags: ['!autodocs'],
} satisfies Meta<typeof ScreenPreview>
export default meta
type Story = StoryObj<typeof meta>
export const Default: Story = {}
