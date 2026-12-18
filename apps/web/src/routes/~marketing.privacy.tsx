import { createFileRoute } from '@tanstack/react-router'
import { marketingHead } from '@/marketing/lib/metadata'
import PrivacyPage, { metadata } from '@/marketing/pages/privacy'

export const Route = createFileRoute('/~marketing/privacy')({
  ssr: true,
  head: () => marketingHead(metadata),
  component: PrivacyPage,
})
