import type { Meta, StoryObj } from '@storybook/react-vite'
import type { ComponentProps } from 'react'
import { fn } from 'storybook/test'
import { AlertEventDetailsDialog } from '@/components/alerts/alert-event-details-dialog'
import { event } from '../fixtures/data'

const meta = {
  title: 'Web Components/Alerts/Alert Event Details Dialog',
  component: AlertEventDetailsDialog,
  args: {
    orgSlug: 'acme',
    event: event as ComponentProps<typeof AlertEventDetailsDialog>['event'],
    open: true,
    canRetryDelivery: true,
    onOpenChange: fn(),
  },
} satisfies Meta<typeof AlertEventDetailsDialog>
export default meta
type Story = StoryObj<typeof meta>
export const Default: Story = {}
export const WorkersMissing: Story = {
  args: {
    event: {
      ...event,
      type: 'workers_missing',
      summary: 'email:receipts has had no worker for 5 min (128 jobs waiting, threshold: 5 min)',
      context: {
        workers: 0,
        waiting: 128,
        minWorkers: 1,
        missingMinutes: 5,
        onlyWhenWaiting: true,
        minutes: 5,
      },
    },
  },
}
export const ScheduleMissed: Story = {
  args: {
    event: {
      ...event,
      type: 'schedule_missed',
      queueName: 'reports:nightly',
      summary:
        'Scheduled job "nightly-report" in reports:nightly has not started: due 2026-10-08 11:50 UTC, 10 min ago (grace: 10 min), and 7 more',
      context: {
        graceMinutes: 10,
        paused: false,
        missedSchedules: 8,
        schedulerId: 'nightly-report',
        dueAt: '2026-10-08T11:50:00.152Z',
        schedules: ['nightly-report', 'invoices', 'cleanup', 'digest', 'export'].map(
          (id, index) => ({
            id,
            dueAt: `2026-10-08T11:${50 - index}:00.152Z`,
            state: index === 2 ? 'stopped' : 'waiting',
          })
        ),
      },
    },
  },
}
