import type { Meta, StoryObj } from '@storybook/react-vite'
import { ReleaseNotes } from '@/marketing/components/v2/release-notes'
import { releases } from '../fixtures/releases'
import '@/marketing/styles/v2.css'
const meta = {
  title: 'Marketing/Release Notes',
  component: ReleaseNotes,
  args: { releases },
  parameters: { layout: 'padded' },
} satisfies Meta<typeof ReleaseNotes>
export default meta
export const Default: StoryObj<typeof meta> = {}
export const WithoutNotes: StoryObj<typeof meta> = {
  args: { releases: [{ ...releases[0], notes: '' }] },
}
