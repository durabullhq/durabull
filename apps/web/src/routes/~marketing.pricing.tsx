import { createFileRoute } from '@tanstack/react-router'
import { marketingHead } from '@/marketing/lib/metadata'
import PricingPage, { metadata } from '@/marketing/pages/pricing'

export const Route = createFileRoute('/~marketing/pricing')({
  ssr: true,
  head: () => marketingHead(metadata),
  component: PricingPage,
})
