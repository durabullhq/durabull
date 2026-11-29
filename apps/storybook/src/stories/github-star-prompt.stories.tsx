import type { Meta, StoryObj } from '@storybook/react-vite'
import { GitHubStarLink, GitHubStarPrompt } from '@/components/github-star-prompt'
import { STAR_PROMPT_STORAGE_KEY, type StarPromptState } from '@/lib/github-star'

/** A returning user who qualifies for the prompt right away. */
function seedEngagedUser() {
  const state: StarPromptState = {
    firstSeenAt: Date.now() - 7 * 86_400_000,
    lastActiveDay: '2000-01-01',
    activeDays: 4,
    snoozedUntil: null,
    snoozes: 0,
    done: null,
  }
  localStorage.setItem(STAR_PROMPT_STORAGE_KEY, JSON.stringify(state))
  return {}
}

const meta = {
  title: 'Web Components/GitHub Star Prompt',
  component: GitHubStarPrompt,
  args: { delayMs: 0 },
  loaders: [seedEngagedUser],
  decorators: [
    (Story) => (
      <div className="min-h-64">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof GitHubStarPrompt>
export default meta
type Story = StoryObj<typeof meta>

/** Appears for people who have come back on a few different days. */
export const Prompt: Story = {}

/** The sidebar footer entry, always available. */
export const SidebarLink: Story = {
  render: () => (
    <div className="w-60 rounded-lg border bg-sidebar p-3">
      <GitHubStarLink />
    </div>
  ),
}
