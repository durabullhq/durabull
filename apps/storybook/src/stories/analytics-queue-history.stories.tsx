import type { Meta, StoryObj } from '@storybook/react-vite'
import { QueueHistoryView } from '@/components/analytics/queue-history'
import { queueHistoryFixture } from '../fixtures/queue-history'

const meta = {
  title: 'Web Components/Analytics/Queue History',
  component: QueueHistoryView,
  args: {
    data: queueHistoryFixture(),
    scope: 'queue',
    compare: false,
    onCompareChange: () => {},
  },
} satisfies Meta<typeof QueueHistoryView>
export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {}
export const WeekOverWeek: Story = {
  args: { compare: true, data: queueHistoryFixture({ windowMinutes: 10_080, compare: true }) },
}
export const Collecting: Story = { args: { data: queueHistoryFixture({ empty: true }) } }
const ready = queueHistoryFixture()
export const CompletedJobsUnknown: Story = {
  args: {
    data: {
      ...ready,
      completed: { status: 'unavailable', reason: 'untraceable' },
      series: ready.series.map((point) => ({ ...point, completedPerMinute: null })),
    },
  },
}
export const ShortenedByPlan: Story = {
  args: {
    compare: true,
    data: {
      ...ready,
      planHistoryDays: 1,
      retentionDays: 1,
      rangeClamped: true,
      previous: { available: false, reason: 'plan', offsetDays: 7, requiredDays: 14 },
    },
  },
}
export const Loading: Story = { args: { data: undefined } }
export const Unavailable: Story = {
  args: { data: undefined, error: new Error('Demo API unavailable') },
}
