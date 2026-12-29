import type { Meta, StoryObj } from '@storybook/react-vite'
import Page from '@/marketing/pages/changelog'
import { releases } from '../fixtures/releases'
import '@/marketing/styles/v2.css'
const meta = {
  title: 'Marketing/Pages/Changelog',
  component: Page,
  args: { releases },
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof Page>
export default meta
export const Default: StoryObj<typeof meta> = {}
