import type { MarketingMetadata as Metadata } from '@/marketing/lib/metadata'
import { McpApps } from '@/marketing/components/mcp/mcp-apps'
import { McpCapabilities } from '@/marketing/components/mcp/mcp-capabilities'
import { McpFaq, McpFinalCta, McpWorksWith } from '@/marketing/components/mcp/mcp-closing'
import { McpConnect } from '@/marketing/components/mcp/mcp-connect'
import { McpHero, McpStats } from '@/marketing/components/mcp/mcp-hero'
import { McpSafety } from '@/marketing/components/mcp/mcp-safety'
import { SiteLayout } from '@/marketing/components/v2/site-layout'
import { SITE_URL } from '@/marketing/lib/config'
import { mcpFaqs } from '@/marketing/lib/mcp-faqs'
import { createBreadcrumbSchema, createFAQSchema, createMetadata } from '@/marketing/lib/seo'

const baseMetadata = createMetadata(
  {
    title: 'Durabull MCP: Operate BullMQ from your AI agent',
    description:
      'Durabull MCP connects Claude, ChatGPT, Codex, Cursor and any MCP client to your BullMQ queues. Triage failures, retry jobs, manage alerts, and check Redis health from a chat, with scoped OAuth and an interactive Queue Explorer app.',
    keywords: [
      'BullMQ MCP',
      'MCP server',
      'Model Context Protocol',
      'MCP Apps',
      'Claude connector',
      'ChatGPT plugin',
      'Cursor MCP',
      'AI agent queue monitoring',
      'agentic operations',
      'Redis',
    ],
  },
  '/mcp'
)

// createMetadata appends the site name and the root layout template appends it again
export const metadata: Metadata = {
  ...baseMetadata,
  title: { absolute: 'Durabull MCP: Operate BullMQ from your AI agent' },
}

export default function McpPage() {
  return (
    <SiteLayout>
      <script
        type="application/ld+json"
        // biome-ignore lint/security/noDangerouslySetInnerHtml: Required for JSON-LD
        dangerouslySetInnerHTML={{
          __html: JSON.stringify([
            createBreadcrumbSchema([
              { name: 'Home', url: SITE_URL },
              { name: 'Durabull MCP', url: `${SITE_URL}/mcp` },
            ]),
            createFAQSchema(mcpFaqs),
          ]),
        }}
      />
      <McpHero />
      <McpStats />
      <McpCapabilities />
      <McpApps />
      <McpWorksWith />
      <McpSafety />
      <McpConnect />
      <McpFaq />
      <McpFinalCta />
    </SiteLayout>
  )
}
