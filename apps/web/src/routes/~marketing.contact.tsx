import { createFileRoute } from '@tanstack/react-router'
import { marketingHead } from '@/marketing/lib/metadata'
import ContactPage, { metadata } from '@/marketing/pages/contact'

export const Route = createFileRoute('/~marketing/contact')({
  ssr: true,
  head: () => marketingHead(metadata),
  component: ContactPage,
})
