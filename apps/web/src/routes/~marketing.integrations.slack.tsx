import { createFileRoute } from '@tanstack/react-router'
import { marketingHead } from '@/marketing/lib/metadata'
import SlackIntegrationPage, { metadata } from '@/marketing/pages/integrations-slack'

export const Route = createFileRoute('/~marketing/integrations/slack')({
  ssr: true,
  head: () => marketingHead(metadata),
  component: SlackIntegrationPage,
})
