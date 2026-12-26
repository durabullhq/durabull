import { V2PlanComparison } from '@/marketing/components/v2/pricing-page'
import type { Meta, StoryObj } from '@storybook/react-vite'
import '@/marketing/styles/v2.css'
const meta = {
  title: 'Marketing/V2 / Pricing Page/V2PlanComparison',
  component: V2PlanComparison,
  args: {},
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof V2PlanComparison>
export default meta
export const Default: StoryObj<typeof meta> = {}
