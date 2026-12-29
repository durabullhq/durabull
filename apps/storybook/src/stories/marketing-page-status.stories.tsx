import type { Meta, StoryObj } from '@storybook/react-vite'
import MarketingErrorPage from '@/marketing/pages/error'
import MarketingNotFoundPage from '@/marketing/pages/not-found'
import '@/marketing/styles/v2.css'

const meta = {
  title: 'Marketing/Pages/Status',
  parameters: { layout: 'fullscreen' },
} satisfies Meta

export default meta
type Story = StoryObj<typeof meta>

export const NotFound: Story = { render: () => <MarketingNotFoundPage /> }
export const ErrorBoundary: Story = { render: () => <MarketingErrorPage reset={() => {}} /> }
