import type { Meta, StoryObj } from '@storybook/react-vite'
import Page from '@/marketing/pages/blog'
import '@/marketing/styles/v2.css'
const meta = {
  title: 'Marketing/Pages/Blog',
  component: Page,
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof Page>
export default meta
export const Default: StoryObj<typeof meta> = {}
