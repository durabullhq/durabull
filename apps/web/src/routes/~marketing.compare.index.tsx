import { createFileRoute } from '@tanstack/react-router'
import { marketingHead } from '@/marketing/lib/metadata'
import ComparePage, { metadata } from '@/marketing/pages/compare'

export const Route = createFileRoute('/~marketing/compare/')({
  ssr: true,
  head: () => marketingHead(metadata),
  component: ComparePage,
})
