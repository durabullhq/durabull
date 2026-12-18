import { DurabullWordmark } from '@/marketing/components/durabull-logo'
import type { Meta, StoryObj } from '@storybook/react-vite'
import '@/marketing/styles/v2.css'
const meta = {
  title: 'Marketing/Durabull Logo/DurabullWordmark',
  component: DurabullWordmark,
  args: {},
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof DurabullWordmark>
export default meta
export const Default: StoryObj<typeof meta> = {}
