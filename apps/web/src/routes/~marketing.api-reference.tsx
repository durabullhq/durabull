import { createFileRoute } from '@tanstack/react-router'
import { marketingHead } from '@/marketing/lib/metadata'
import ApiReferencePage, { metadata } from '@/marketing/pages/api-reference'

export const Route = createFileRoute('/~marketing/api-reference')({
  ssr: true,
  head: () => marketingHead(metadata),
  component: ApiReferencePage,
})
