import type { Meta, StoryObj } from '@storybook/react-vite'
import Page from '@/marketing/pages/about'
import '@/marketing/styles/v2.css'
const meta = {
  title: 'Marketing/Pages/About',
  component: Page,
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof Page>
export default meta
export const Default: StoryObj<typeof meta> = {}
