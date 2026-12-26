import { McpSafety } from '@/marketing/components/mcp/mcp-safety'
import type { Meta, StoryObj } from '@storybook/react-vite'
import '@/marketing/styles/v2.css'
const meta = {
  title: 'Marketing/MCP / Safety/McpSafety',
  component: McpSafety,
  args: {},
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof McpSafety>
export default meta
export const Default: StoryObj<typeof meta> = {}
