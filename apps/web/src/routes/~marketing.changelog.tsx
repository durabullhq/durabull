import { createFileRoute } from '@tanstack/react-router'
import { marketingHead } from '@/marketing/lib/metadata'
import ChangelogPage, { metadata } from '@/marketing/pages/changelog'

export const Route = createFileRoute('/~marketing/changelog')({
  ssr: true,
  head: () => marketingHead(metadata),
  component: ChangelogPage,
})
