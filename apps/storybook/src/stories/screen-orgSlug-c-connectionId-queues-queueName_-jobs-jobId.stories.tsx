import type { Meta, StoryObj } from '@storybook/react-vite'
import { ScreenPreview } from '../screen-preview'

const meta = {
  title: 'Web Screens/Connection/Job Detail',
  component: ScreenPreview,
  args: { path: '/acme/c/demo-redis/queues/email%3Areceipts/jobs/job-1042' },
  parameters: { layout: 'fullscreen' },
  tags: ['!autodocs'],
} satisfies Meta<typeof ScreenPreview>
export default meta
type Story = StoryObj<typeof meta>
export const Default: Story = {}
export const Viewer: Story = { parameters: { viewer: true } }
export const Dependencies: Story = {
  args: { path: '/acme/c/demo-redis/queues/email%3Areceipts/jobs/job-1042?tab=dependencies' },
}
export const Empty: Story = { parameters: { fixtureState: 'empty' } }
export const Loading: Story = { parameters: { fixtureState: 'loading' } }
export const Unavailable: Story = { parameters: { fixtureState: 'error' } }
