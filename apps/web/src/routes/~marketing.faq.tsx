import { createFileRoute } from '@tanstack/react-router'
import { marketingHead } from '@/marketing/lib/metadata'
import FAQPage, { metadata } from '@/marketing/pages/faq'

export const Route = createFileRoute('/~marketing/faq')({
  ssr: true,
  head: () => marketingHead(metadata),
  component: FAQPage,
})
