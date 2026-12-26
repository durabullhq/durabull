import type { Meta, StoryObj } from '@storybook/react-vite'
import { RoleLoadError, ViewOnlyBadge, ViewOnlyPage } from '@/components/view-only'

const meta = {
  title: 'Web Components/View Only',
  component: ViewOnlyPage,
  args: { title: 'You cannot create alert rules', backTo: '/acme' },
  parameters: { viewer: true },
} satisfies Meta<typeof ViewOnlyPage>
export default meta
type Story = StoryObj<typeof meta>
export const Page: Story = {}
/** Sits next to the page title for viewers; hover or focus explains it. */
export const TitleBadge: Story = { render: () => <ViewOnlyBadge /> }
/** Instead of an editing page, when the role request failed. */
export const LoadError: Story = { render: () => <RoleLoadError message="API error: 500" /> }
