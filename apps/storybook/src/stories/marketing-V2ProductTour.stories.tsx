import { V2ProductTour } from '@/marketing/components/v2/showcase'
import type { Meta, StoryObj } from '@storybook/react-vite'
import '@/marketing/styles/v2.css'
const meta = {
  title: 'Marketing/V2 / Showcase/V2ProductTour',
  component: V2ProductTour,
  args: {},
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof V2ProductTour>
export default meta
export const Default: StoryObj<typeof meta> = {}
