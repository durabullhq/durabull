import type { Meta, StoryObj } from '@storybook/react-vite'
import { ActivityPage } from '@/components/settings/activity-page'

const meta = {
  title: 'Web Components/Settings/Activity Page',
  component: ActivityPage,
  parameters: { billingScenario: 'business' },
} satisfies Meta<typeof ActivityPage>
export default meta
type Story = StoryObj<typeof meta>
export const Default: Story = {}
export const Empty: Story = { parameters: { fixtureState: 'empty' } }
export const LoadFailed: Story = { parameters: { fixtureState: 'error' } }
/** The plan does not include it. */
export const Locked: Story = { parameters: { billingScenario: 'team' } }
/** Members and viewers cannot open it. */
export const NotAnAdmin: Story = { parameters: { viewer: true } }
