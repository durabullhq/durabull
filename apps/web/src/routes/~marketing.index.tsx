import { createFileRoute } from '@tanstack/react-router'
import { marketingHead } from '@/marketing/lib/metadata'
import HomePage, { metadata } from '@/marketing/pages/home'

export const Route = createFileRoute('/~marketing/')({
  ssr: true,
  head: () => marketingHead(metadata),
  component: HomePage,
})
