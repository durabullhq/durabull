import { createFileRoute } from '@tanstack/react-router'
import { marketingHead } from '@/marketing/lib/metadata'
import McpPage, { metadata } from '@/marketing/pages/mcp'

export const Route = createFileRoute('/~marketing/mcp')({
  ssr: true,
  head: () => marketingHead(metadata),
  component: McpPage,
})
