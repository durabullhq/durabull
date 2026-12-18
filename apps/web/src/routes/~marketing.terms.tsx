import { createFileRoute } from '@tanstack/react-router'
import { marketingHead } from '@/marketing/lib/metadata'
import TermsPage, { metadata } from '@/marketing/pages/terms'

export const Route = createFileRoute('/~marketing/terms')({
  ssr: true,
  head: () => marketingHead(metadata),
  component: TermsPage,
})
