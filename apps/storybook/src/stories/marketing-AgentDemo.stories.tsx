import { AgentDemo } from '@/marketing/components/mcp/agent-demo'
import type { Meta, StoryObj } from '@storybook/react-vite'
import '@/marketing/styles/v2.css'
const meta = {
  title: 'Marketing/MCP / Agent demo/AgentDemo',
  component: AgentDemo,
  args: {},
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof AgentDemo>
export default meta
export const Default: StoryObj<typeof meta> = {}
