import { createFileRoute } from '@tanstack/react-router'
import { marketingHead } from '@/marketing/lib/metadata'
import FeaturesPage, { metadata } from '@/marketing/pages/features'

export const Route = createFileRoute('/~marketing/features')({
  ssr: true,
  head: () => marketingHead(metadata),
  component: FeaturesPage,
})
