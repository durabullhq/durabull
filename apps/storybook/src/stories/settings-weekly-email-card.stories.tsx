import type { Meta, StoryObj } from '@storybook/react-vite'
import { WeeklyEmailCard } from '@/components/settings/weekly-email-card'

const meta = {
  title: 'Web Components/Settings/Weekly Email Card',
  component: WeeklyEmailCard,
  decorators: [
    (Story) => (
      <div className="max-w-4xl">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof WeeklyEmailCard>
export default meta
type Story = StoryObj<typeof meta>
export const Default: Story = {}
export const Loading: Story = { parameters: { fixtureState: 'loading' } }
export const LoadingFailed: Story = { parameters: { fixtureState: 'error' } }
