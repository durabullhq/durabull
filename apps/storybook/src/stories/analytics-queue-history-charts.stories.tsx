import type { Meta, StoryObj } from '@storybook/react-vite'
import { QueueHistoryCharts } from '@/components/analytics/queue-history-charts'
import { queueHistoryFixture } from '../fixtures/queue-history'

const meta = {
  title: 'Web Components/Analytics/Queue History Charts',
  component: QueueHistoryCharts,
  args: { data: queueHistoryFixture() },
} satisfies Meta<typeof QueueHistoryCharts>
export default meta
type Story = StoryObj<typeof meta>
export const Default: Story = {}
export const WeekOverWeek: Story = {
  args: { data: queueHistoryFixture({ windowMinutes: 10_080, compare: true }) },
}
