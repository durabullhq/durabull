import type { Meta, StoryObj } from '@storybook/react-vite'
import McpPage from '@/marketing/pages/mcp'
import '@/marketing/styles/v2.css'
const meta = {
  title: 'Marketing/Pages/MCP',
  component: McpPage,
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof McpPage>
export default meta
export const Default: StoryObj<typeof meta> = {}
