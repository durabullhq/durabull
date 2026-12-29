import { createFileRoute } from '@tanstack/react-router'
import { marketingHead } from '@/marketing/lib/metadata'
import AboutPage, { metadata } from '@/marketing/pages/about'

export const Route = createFileRoute('/~marketing/about')({
  ssr: true,
  head: () => marketingHead(metadata),
  component: AboutPage,
})
