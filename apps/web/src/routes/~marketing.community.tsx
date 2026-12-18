import { createFileRoute } from '@tanstack/react-router'
import { marketingHead } from '@/marketing/lib/metadata'
import CommunityPage, { metadata } from '@/marketing/pages/community'

export const Route = createFileRoute('/~marketing/community')({
  ssr: true,
  head: () => marketingHead(metadata),
  component: CommunityPage,
})
