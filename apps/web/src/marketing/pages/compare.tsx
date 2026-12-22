import { CompareHubPage } from '@/marketing/components/compare/hub-page'
import { editorialImagePath } from '@/marketing/lib/compare/editorial'
import { createAbsoluteMetadata } from '@/marketing/lib/seo'

export const metadata = createAbsoluteMetadata(
  {
    ogImage: editorialImagePath('compare'),
    title: 'Compare Durabull to BullMQ dashboards and job platforms',
    description:
      'Compare BullMQ dashboards, job runtimes, and observability tools by deployment, features, pricing, and tradeoffs. Official sources linked on every comparison.',
    keywords: [
      'BullMQ dashboard comparison',
      'Bull Board alternative',
      'best BullMQ dashboard',
      'BullMQ MCP',
      'Taskforce.sh alternative',
    ],
  },
  '/compare'
)

export default function ComparePage() {
  return <CompareHubPage />
}
