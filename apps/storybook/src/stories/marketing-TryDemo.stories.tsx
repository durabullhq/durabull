import type { Meta, StoryObj } from '@storybook/react-vite'
import { TryDemo } from '@/marketing/components/try-demo'
import '@/marketing/styles/v2.css'

const meta = {
  title: 'Marketing/TryDemo',
  component: TryDemo,
  args: {
    className:
      'v2-btn-ghost inline-flex items-center gap-2 rounded-lg px-6 py-3 text-[15px] font-medium',
  },
} satisfies Meta<typeof TryDemo>
export default meta
export const Default: StoryObj<typeof meta> = {}
