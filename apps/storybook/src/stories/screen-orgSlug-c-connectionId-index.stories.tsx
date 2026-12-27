import type { Meta, StoryObj } from '@storybook/react-vite'
import { ScreenPreview } from '../screen-preview'

const meta = {
  title: 'Web Screens/Connection/Queues',
  component: ScreenPreview,
  args: { path: '/acme/c/demo-redis/' },
  parameters: { layout: 'fullscreen' },
  tags: ['!autodocs'],
} satisfies Meta<typeof ScreenPreview>
export default meta
type Story = StoryObj<typeof meta>
export const Default: Story = {}
export const Empty: Story = { parameters: { fixtureState: 'empty' } }
export const Loading: Story = { parameters: { fixtureState: 'loading' } }
export const Unavailable: Story = { parameters: { fixtureState: 'error' } }
export const QueuesWithoutAlerts: Story = { parameters: { fixtureState: 'no-alerts' } }
/** The answer about alert rules arrives 50 ms after the queues, as on most page loads. */
export const OfferWithQueues: Story = { parameters: { fixtureState: 'no-alerts-equal' } }
/** The answer about alert rules arrives long after the queues. */
export const LateOffer: Story = { parameters: { fixtureState: 'no-alerts-late' } }
