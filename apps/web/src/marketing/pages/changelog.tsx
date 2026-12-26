import type { MarketingMetadata as Metadata } from '@/marketing/lib/metadata'
import { ContentPage } from '@/marketing/components/v2/content-page'
import { SiteLayout } from '@/marketing/components/v2/site-layout'
import { CONTACT_EMAIL } from '@/marketing/lib/config'
import { createAbsoluteMetadata } from '@/marketing/lib/seo'

export const metadata: Metadata = createAbsoluteMetadata(
  {
    title: 'Changelog',
    description: "See what's new in Durabull — from fresh features to reliability upgrades.",
    keywords: ['Durabull changelog', 'BullMQ dashboard updates', 'product updates'],
  },
  '/changelog'
)

export default function ChangelogPage() {
  return (
    <SiteLayout>
      <ContentPage
        label="Product Updates"
        title="Changelog"
        intro="See what's new in Durabull — from fresh features to reliability upgrades."
        primaryCta={{
          label: 'View Releases',
          to: 'https://github.com/durabullhq/durabull/releases',
        }}
        secondaryCta={{ label: 'View Roadmap', to: '/roadmap' }}
        sections={[
          {
            title: 'Release notes',
            description: 'See published versions, release notes, and desktop assets on GitHub.',
          },
        ]}
        note={`Looking for a specific update? Email us at ${CONTACT_EMAIL}.`}
      />
    </SiteLayout>
  )
}
