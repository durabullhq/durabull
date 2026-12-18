import { V2PricingPlans } from '@/marketing/components/v2/pricing-page'
import type { Meta, StoryObj } from '@storybook/react-vite'
import '@/marketing/styles/v2.css'
const meta = {
  title: 'Marketing/V2 / Pricing Page/V2PricingPlans',
  component: V2PricingPlans,
  args: {},
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof V2PricingPlans>
export default meta
export const Default: StoryObj<typeof meta> = {}
