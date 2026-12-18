import { createFileRoute } from '@tanstack/react-router'
import { marketingHead } from '@/marketing/lib/metadata'
import RoadmapPage, { metadata } from '@/marketing/pages/roadmap'

export const Route = createFileRoute('/~marketing/roadmap')({
  ssr: true,
  head: () => marketingHead(metadata),
  component: RoadmapPage,
})
