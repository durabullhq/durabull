import { McpFaq, McpFinalCta, McpWorksWith } from '@/marketing/components/mcp/mcp-closing'
import type { Meta, StoryObj } from '@storybook/react-vite'
import '@/marketing/styles/v2.css'
const meta = {
  title: 'Marketing/MCP / Closing/McpWorksWith',
  component: McpWorksWith,
  args: {},
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof McpWorksWith>
export default meta
export const Default: StoryObj<typeof meta> = {}
export const Faq: StoryObj<typeof meta> = { render: () => <McpFaq /> }
export const FinalCta: StoryObj<typeof meta> = { render: () => <McpFinalCta /> }
