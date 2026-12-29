import type { Meta, StoryObj } from '@storybook/react-vite'
import SlackIntegrationPage from '@/marketing/pages/integrations-slack'
import '@/marketing/styles/v2.css'
const meta = {
  title: 'Marketing/Pages/Slack Integration',
  component: SlackIntegrationPage,
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof SlackIntegrationPage>
export default meta
export const Default: StoryObj<typeof meta> = {}
