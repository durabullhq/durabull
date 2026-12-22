import { createFileRoute } from '@tanstack/react-router'
import { marketingHead } from '@/marketing/lib/metadata'
import BlogIndexPage, { metadata } from '@/marketing/pages/blog'

export const Route = createFileRoute('/~marketing/blog/')({
  ssr: true,
  head: () => marketingHead(metadata),
  component: BlogIndexPage,
})
