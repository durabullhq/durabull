import { createFileRoute } from '@tanstack/react-router'
import { marketingHead } from '@/marketing/lib/metadata'
import DocsPage, { metadata } from '@/marketing/pages/docs'

export const Route = createFileRoute('/~marketing/docs')({
  ssr: true,
  head: () => marketingHead(metadata),
  component: DocsPage,
})
