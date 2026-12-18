import { V2Hero } from '@/marketing/components/v2/hero'
import type { Meta, StoryObj } from '@storybook/react-vite'
import '@/marketing/styles/v2.css'
const meta = {
  title: 'Marketing/V2 / Hero/V2Hero',
  component: V2Hero,
  args: {},
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof V2Hero>
export default meta
export const Default: StoryObj<typeof meta> = {}
