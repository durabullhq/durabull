import { V2Pricing } from '@/marketing/components/v2/deploy'
import type { Meta, StoryObj } from '@storybook/react-vite'
import '@/marketing/styles/v2.css'
const meta = {
  title: 'Marketing/V2 / Deploy/V2Pricing',
  component: V2Pricing,
  args: {},
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof V2Pricing>
export default meta
export const Default: StoryObj<typeof meta> = {}
