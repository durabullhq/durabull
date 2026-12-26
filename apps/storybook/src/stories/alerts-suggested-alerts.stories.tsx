import type { Meta, StoryObj } from '@storybook/react-vite'
import { SuggestedAlerts } from '@/components/alerts/suggested-alerts'

const meta = {
  title: 'Web Components/Alerts/Suggested Alerts',
  component: SuggestedAlerts,
  args: { orgSlug: 'acme', connectionId: 'demo-redis', placement: 'incidents' },
  parameters: { fixtureState: 'no-alerts' },
  // "Not now" is remembered in the browser; every story starts with the offer.
  beforeEach: () => localStorage.removeItem('durabull:suggested-alerts-dismissed:demo-redis'),
} satisfies Meta<typeof SuggestedAlerts>
export default meta
type Story = StoryObj<typeof meta>
export const AlertsPage: Story = {}
/** One line above the queues; "Choose alerts" opens the same choices in a dialog. */
export const QueuesPage: Story = { args: { placement: 'queues' } }
export const PlanWithLittleRoom: Story = { parameters: { billingScenario: 'free-with-room' } }
export const PlanFull: Story = { parameters: { billingScenario: 'free-at-limit' } }
/** No saved destination, and the server cannot send email. */
export const NobodyToTell: Story = { parameters: { fixtureState: 'no-alerts-no-recipient' } }
