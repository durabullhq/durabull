import type { MarketingMetadata as Metadata } from '@/marketing/lib/metadata'
import { V2Agents } from '@/marketing/components/v2/agents'
import { V2FinalCta } from '@/marketing/components/v2/closing'
import { V2Deploy, V2Pricing } from '@/marketing/components/v2/deploy'
import { V2Faq } from '@/marketing/components/v2/faq'
import { V2GettingStarted, V2Problem, V2ValueGrid } from '@/marketing/components/v2/features'
import { V2Hero } from '@/marketing/components/v2/hero'
import { V2LogoMarquee } from '@/marketing/components/v2/logo-marquee'
import { V2Showcase } from '@/marketing/components/v2/showcase'
import { SiteLayout } from '@/marketing/components/v2/site-layout'
import {
  createMetadata,
  createOrganizationSchema,
  createSoftwareApplicationSchema,
  createWebSiteSchema,
} from '@/marketing/lib/seo'

export const metadata: Metadata = createMetadata(
  {
    title: 'Durabull — Agentic operations for BullMQ',
    description:
      'Monitor, debug, and operate BullMQ queues from one dashboard, or from Claude, ChatGPT, Cursor, and any MCP client through Durabull MCP. Inspect jobs, fix failures, manage schedulers, and configure alerts.',
    keywords: [
      'BullMQ',
      'Redis',
      'queue',
      'job queue',
      'background jobs',
      'admin dashboard',
      'monitoring',
      'Node.js',
      'MCP server',
      'AI agents',
      'Apple Silicon macOS app',
      'Windows app',
      'Homebrew',
    ],
  },
  '/'
)

export default function HomePage() {
  return (
    <SiteLayout>
      <script
        type="application/ld+json"
        // biome-ignore lint/security/noDangerouslySetInnerHtml: Required for JSON-LD
        dangerouslySetInnerHTML={{
          __html: JSON.stringify([
            createWebSiteSchema(),
            createOrganizationSchema(),
            createSoftwareApplicationSchema(),
          ]),
        }}
      />
      <V2Hero />
      <V2LogoMarquee />
      <V2Agents />
      <V2ValueGrid />
      <V2Showcase />
      <V2Problem />
      <V2Deploy />
      <V2GettingStarted />
      <V2Pricing />
      <V2Faq />
      <V2FinalCta />
    </SiteLayout>
  )
}
