import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { structure } from 'fumadocs-core/mdx-plugins'
import { type AdvancedIndex, createSearchAPI } from 'fumadocs-core/search/server'
import { articles } from '../src/marketing/lib/compare/articles'
import { alternativeTargets, competitors } from '../src/marketing/lib/compare/catalog'
import { REVIEWED_DATE } from '../src/marketing/lib/compare/editorial'
import { MCP_FACTS } from '../src/marketing/lib/mcp-facts'
import { docsDirectory } from './docs-directory'
import { generateEditorialImages } from './generate-editorial-images'

const webRoot = resolve(import.meta.dirname, '..')
const repoRoot = resolve(webRoot, '../..')
const docsRoot = docsDirectory()
const outputRoot = resolve(webRoot, '.marketing-public')

const SITE_URL = (process.env.NEXT_PUBLIC_SITE_URL?.trim() || 'https://durabull.io').replace(
  /\/$/,
  ''
)
const WEB_APP_URL = (
  process.env.NEXT_PUBLIC_WEB_APP_URL?.trim() || 'https://app.durabull.io'
).replace(/\/$/, '')
const GITHUB_REPO_URL = 'https://github.com/durabullhq/durabull'

const verifiedCompetitors = competitors.filter((item) => item.researchStatus !== 'limited')

interface DocPageMeta {
  slug: string
  relativePath: string
  title: string
  description: string
  body: string
}

interface MetaSection {
  name: string
  slugs: string[]
}

const MARKETING_LINKS = [
  {
    path: '/',
    title: 'Home',
    description:
      'Product overview: modern BullMQ dashboard for browser, desktop, and self-hosted deployments.',
  },
  {
    path: '/features',
    title: 'Features',
    description:
      'Queue monitoring, job debugging, scheduling, workers topology, and team workflows.',
  },
  {
    path: '/pricing',
    title: 'Pricing',
    description:
      'Durabull Cloud plans per organization (Free, Team $9/month, Business $29/month, Enterprise) and free self-hosting.',
  },
  {
    path: '/docs',
    title: 'Documentation hub',
    description: 'Entry point linking to installation, self-hosting, and operational guides.',
  },
  {
    path: '/faq',
    title: 'FAQ',
    description: 'Common questions about BullMQ monitoring, deployment modes, and Durabull usage.',
  },
  {
    path: '/api-reference',
    title: 'API reference landing',
    description: 'Overview of Durabull HTTP API resources with links to detailed docs.',
  },
  {
    path: '/mcp',
    title: 'Durabull MCP',
    description: `Operate BullMQ from Claude, ChatGPT, Cursor, and any MCP client. ${MCP_FACTS.tools} tools, OAuth scopes, Queue Explorer.`,
  },
  {
    path: '/integrations/slack',
    title: 'Durabull for Slack',
    description:
      'BullMQ alert incidents in Slack with acknowledge, resolve, snooze and retry buttons, /durabull queue and job lookups, App Home and link previews. Team plan and up.',
  },
  {
    path: '/compare',
    title: 'Comparison hub',
    description:
      'Durabull versus Bull Board, Taskforce.sh, Workbench, Inngest, Trigger.dev, Temporal, Datadog, and other queue tools.',
  },
]

const OPTIONAL_LINKS = [
  { path: '/about', title: 'About', description: 'Background on the Durabull project and team.' },
  {
    path: '/product',
    title: 'Product',
    description: 'Product positioning and capability summary.',
  },
  {
    path: '/blog',
    title: 'Guides',
    description: 'BullMQ monitoring, dashboards, MCP, and managed-platform cost breakdowns.',
  },
  {
    path: '/changelog',
    title: 'Changelog',
    description: 'Release history and notable changes.',
  },
  { path: '/roadmap', title: 'Roadmap', description: 'Planned features and direction.' },
  {
    path: '/community',
    title: 'Community',
    description: 'Community channels and participation.',
  },
  { path: '/contact', title: 'Contact', description: 'Reach the team at hello@durabull.io.' },
  {
    path: '/privacy',
    title: 'Privacy policy',
    description: 'Privacy practices for the marketing site and product.',
  },
  {
    path: '/terms',
    title: 'Terms of service',
    description: 'Terms governing use of Durabull services.',
  },
]

const STATIC_SITEMAP_PATHS = [
  '/',
  '/mcp',
  '/integrations/slack',
  '/compare',
  '/blog',
  '/features',
  '/pricing',
  '/docs',
  '/documentation',
  '/faq',
  '/about',
  '/api-reference',
  '/changelog',
  '/community',
  '/contact',
  '/privacy',
  '/product',
  '/roadmap',
  '/terms',
]

function toTitleCase(segment: string): string {
  return segment
    .split('-')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ')
}

function parseFrontmatter(content: string): { frontmatter: Record<string, string>; body: string } {
  const match = content.match(/^---\n([\s\S]*?)\n---\n?/)
  if (!match) return { frontmatter: {}, body: content }
  const frontmatter: Record<string, string> = {}
  for (const line of match[1].split('\n')) {
    const kv = line.match(/^([A-Za-z0-9_]+):\s*(.*)$/)
    if (!kv) continue
    frontmatter[kv[1]] = kv[2].replace(/^['"]|['"]$/g, '').trim()
  }
  return { frontmatter, body: content.slice(match[0].length) }
}

function stripMdxSyntax(content: string): string {
  return content
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`]*`/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[#>*_~|-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function slugToDocPath(slug: string): string {
  return slug === 'index' ? '/documentation' : `/documentation/${slug}`
}

function absoluteUrl(path: string): string {
  return path === '/' ? `${SITE_URL}/` : `${SITE_URL}${path}`
}

async function collectMdxFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true })
  const groups = await Promise.all(
    entries.map(async (entry) => {
      const fullPath = resolve(dir, entry.name)
      if (entry.isDirectory()) return collectMdxFiles(fullPath)
      return entry.isFile() && entry.name.endsWith('.mdx') ? [fullPath] : []
    })
  )
  return groups.flat().sort()
}

async function loadDocPages(): Promise<Map<string, DocPageMeta>> {
  const files = await collectMdxFiles(docsRoot)
  const pages = await Promise.all(
    files.map(async (fullPath) => {
      const relativePath = fullPath.replace(`${docsRoot}/`, '')
      const slug = relativePath.replace(/\.mdx$/, '')
      const { frontmatter, body } = parseFrontmatter(await readFile(fullPath, 'utf8'))
      const fallbackTitle = toTitleCase(slug.split('/').pop() || slug)
      return [
        slug,
        {
          slug,
          relativePath,
          title: frontmatter.title || fallbackTitle,
          description:
            frontmatter.description ||
            `Durabull documentation: ${fallbackTitle.replace(/ And /g, ' and ')}.`,
          body: body.trim(),
        },
      ] as const
    })
  )
  return new Map(pages)
}

function parseMetaSections(pages: string[]): MetaSection[] {
  const sections: MetaSection[] = []
  let current: MetaSection | null = null
  for (const entry of pages) {
    if (entry.startsWith('---') && entry.endsWith('---')) {
      current = { name: entry.slice(3, -3).trim(), slugs: [] }
      sections.push(current)
      continue
    }
    if (!current) {
      current = { name: 'Documentation', slugs: [] }
      sections.push(current)
    }
    current.slugs.push(entry)
  }
  return sections
}

function formatLink(path: string, title: string, description: string): string {
  return `- [${title}](${absoluteUrl(path)}): ${description}`
}

function formatDocLink(page: DocPageMeta): string {
  return formatLink(slugToDocPath(page.slug), page.title, page.description)
}

function buildLlmsTxt(docPages: Map<string, DocPageMeta>, metaSections: MetaSection[]): string {
  const lines: string[] = [
    '# Durabull',
    '',
    '> Durabull is a BullMQ management platform for monitoring queues, inspecting and retrying jobs, managing schedulers, and debugging background work in browser, desktop, and self-hosted environments.',
    '',
    'Use this file to find authoritative product and documentation URLs on durabull.io.',
    'Prefer linked documentation pages over marketing summaries when answering setup, operations, or API questions.',
    '',
    `- Product app: ${WEB_APP_URL}`,
    `- Source code: ${GITHUB_REPO_URL}`,
    `- Sitemap: ${absoluteUrl('/sitemap.xml')}`,
    '',
    '## Product',
    '',
    ...MARKETING_LINKS.map((link) => formatLink(link.path, link.title, link.description)),
    '',
    '## External',
    '',
    `- [Durabull web app](${WEB_APP_URL}): Sign in to managed queues, jobs, workers, and alerts.`,
    `- [GitHub repository](${GITHUB_REPO_URL}): Source, issues, and desktop release downloads.`,
    `- [Latest GitHub release](${GITHUB_REPO_URL}/releases/latest): Desktop installers and release artifacts.`,
    '',
    '## Comparisons',
    '',
    'Durabull is a BullMQ operations dashboard with Redis auto-discovery, multiple environments, alerts (Slack with in-message actions, email, signed webhooks, Linear), and a hosted MCP server. It does not replace Inngest, Trigger.dev, or Temporal. Those platforms replace the queue runtime.',
    '',
    ...verifiedCompetitors.map((item) =>
      formatLink(`/compare/${item.slug}`, item.title, item.description)
    ),
    '',
    '## Alternatives pages',
    '',
    ...alternativeTargets().map((item) =>
      formatLink(
        `/alternatives/${item.slug}`,
        item.alternativesTitle ?? `${item.name} alternatives`,
        item.alternativesDescription ?? item.description
      )
    ),
    '',
    '## Guides',
    '',
    ...articles.map((item) => formatLink(`/blog/${item.slug}`, item.title, item.description)),
  ]

  const listedSlugs = new Set<string>()
  for (const section of metaSections) {
    const sectionPages = section.slugs
      .map((slug) => docPages.get(slug))
      .filter((page): page is DocPageMeta => page !== undefined)
    if (sectionPages.length === 0) continue
    for (const page of sectionPages) listedSlugs.add(page.slug)
    lines.push('', `## ${section.name}`, '', ...sectionPages.map(formatDocLink))
  }

  const orphanPages = [...docPages.values()]
    .filter((page) => !listedSlugs.has(page.slug) && page.slug !== 'documentation-checklist')
    .sort((a, b) => a.title.localeCompare(b.title))
  if (orphanPages.length > 0) {
    lines.push('', '## Additional documentation', '', ...orphanPages.map(formatDocLink))
  }

  lines.push(
    '',
    '## Optional',
    '',
    ...OPTIONAL_LINKS.map((link) => formatLink(link.path, link.title, link.description))
  )

  const checklist = docPages.get('documentation-checklist')
  if (checklist) lines.push(formatDocLink(checklist))
  lines.push('')
  return lines.join('\n')
}

function buildLlmsFullTxt(docPages: Map<string, DocPageMeta>, metaSections: MetaSection[]): string {
  const orderedSlugs = new Set<string>()
  for (const section of metaSections) {
    for (const slug of section.slugs) orderedSlugs.add(slug)
  }
  for (const slug of [...docPages.keys()].sort()) orderedSlugs.add(slug)

  const chunks: string[] = [
    '# Durabull documentation (full text)',
    '',
    `> Plain-text export of Durabull documentation from ${SITE_URL}. Generated for LLM context; prefer ${absoluteUrl('/llms.txt')} for curated links.`,
    '',
  ]

  for (const slug of orderedSlugs) {
    const page = docPages.get(slug)
    if (!page) continue
    const plainBody = stripMdxSyntax(page.body)
    if (!plainBody) continue
    chunks.push(
      `## ${page.title}`,
      '',
      `URL: ${absoluteUrl(slugToDocPath(slug))}`,
      '',
      page.description,
      '',
      plainBody,
      '',
      '---',
      ''
    )
  }

  chunks.push(
    '',
    '## Comparison coverage',
    '',
    `Durabull discovers BullMQ queues by scanning Redis meta keys. Redis-backed BullMQ inspection needs no Durabull worker SDK. Historical BullMQ completion metrics require worker metrics configuration; live counts are separate. Durabull Cloud is billed per organization: Free, Team $9/month ($90/year), Business $29/month ($290/year), Enterprise by agreement; no per-job fees. License is Apache-2.0 (OSI-approved open source). MCP lives at the app origin /mcp with ${MCP_FACTS.tools} tools and opt-in writes.`,
    ''
  )

  for (const item of verifiedCompetitors) {
    chunks.push(
      `## ${item.title}`,
      '',
      `URL: ${absoluteUrl(`/compare/${item.slug}`)}`,
      '',
      item.description,
      '',
      item.intro,
      `Reviewed: ${REVIEWED_DATE}. Published by Durabull; documentation comparison, not a benchmark.`,
      `Sources: ${item.sources.map((source) => `${source.label}: ${source.url}`).join('; ')}`,
      `Pricing: ${item.pricing}`,
      `License: ${item.license}`,
      ...(item.costs
        ? [
            item.costs.caption,
            ...item.costs.rows.map(
              (row) =>
                `${row.volume}: ${row.competitor}. Unit: ${row.unit}. Durabull dashboard fee: ${row.durabull}; infrastructure is separate.`
            ),
          ]
        : []),
      '',
      `How it connects: ${item.howItConnects}`,
      '',
      `When to choose them: ${item.whenToChooseThem}`,
      '',
      `When to choose Durabull: ${item.whenToChooseDurabull}`,
      '',
      '---',
      ''
    )
  }

  for (const article of articles) {
    chunks.push(
      `## ${article.title}`,
      '',
      `URL: ${absoluteUrl(`/blog/${article.slug}`)}`,
      '',
      article.description,
      '',
      article.intro,
      `Short answer: ${article.takeaway}`,
      `Published: ${article.datePublished}. Reviewed: ${article.dateModified ?? article.datePublished}. Author: Durabull.`,
      `Sources: ${article.sources.map((source) => `${source.label}: ${source.url}`).join('; ')}`,
      '',
      ...article.sections.flatMap((section) => [
        section.heading,
        '',
        ...section.body,
        ...(section.code ? [section.code.value, section.code.caption ?? ''] : []),
        ...(section.sourceUrls ?? []),
        '',
      ]),
      '---',
      ''
    )
  }

  return `${chunks.join('\n').trimEnd()}\n`
}

function buildSitemapXml(docPages: Map<string, DocPageMeta>): string {
  const docPaths = [...docPages.values()]
    .filter((page) => page.slug !== 'documentation-checklist')
    .map((page) => slugToDocPath(page.slug))
  const entries: { path: string; modified?: string }[] = [
    ...[...new Set([...STATIC_SITEMAP_PATHS, ...docPaths])].map((path) => ({ path })),
    ...verifiedCompetitors.map((item) => ({
      path: `/compare/${item.slug}`,
      modified: REVIEWED_DATE,
    })),
    ...alternativeTargets()
      .filter((item) => item.researchStatus !== 'limited')
      .map((item) => ({ path: `/alternatives/${item.slug}`, modified: REVIEWED_DATE })),
    ...articles.map((item) => ({
      path: `/blog/${item.slug}`,
      modified: item.dateModified ?? item.datePublished,
    })),
  ]
  const escapeXml = (value: string) =>
    value
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&apos;')
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries
    .map(
      ({ path, modified }) =>
        `  <url><loc>${escapeXml(`${SITE_URL}${path === '/' ? '/' : `${path}/`}`)}</loc>${modified ? `<lastmod>${modified}</lastmod>` : ''}</url>`
    )
    .join('\n')}\n</urlset>\n`
}

async function generateSearchIndexes(docPages: Map<string, DocPageMeta>) {
  // 1. Advanced section-level Fumadocs search index served at /api/search
  const advancedIndexes: AdvancedIndex[] = [...docPages.values()].map((page) => {
    const url = slugToDocPath(page.slug)
    const segments = page.relativePath.split('/').slice(0, -1)
    return {
      id: url,
      title: page.title,
      description: page.description,
      breadcrumbs: ['Documentation', ...segments.map(toTitleCase)],
      structuredData: structure(page.body),
      url,
      keywords: `${page.title} ${page.description}`.trim(),
    }
  })
  const advancedApi = createSearchAPI('advanced', { indexes: () => advancedIndexes })
  const response = await advancedApi.staticGET()
  if (!response.ok) throw new Error('Could not build documentation search index')
  await mkdir(resolve(outputRoot, 'api'), { recursive: true })
  await writeFile(resolve(outputRoot, 'api/search'), await response.text(), 'utf8')

  // 2. Simple combined search index served at /search-index.json
  const simpleIndexes = [
    ...[...docPages.values()].map((page) => {
      const segments = page.relativePath.split('/').slice(0, -1)
      return {
        title: page.title,
        description: page.description,
        breadcrumbs: ['Documentation', ...segments.map(toTitleCase)],
        content: stripMdxSyntax(page.body),
        url: slugToDocPath(page.slug),
        keywords: `${page.title} ${page.description}`.trim(),
      }
    }),
    ...articles.map((article) => ({
      title: article.title,
      description: article.description,
      breadcrumbs: ['Guides', article.category],
      content: [
        article.takeaway,
        article.intro,
        ...article.sections.flatMap((section) => [section.heading, ...section.body]),
      ].join(' '),
      url: `/blog/${article.slug}`,
      keywords: article.keywords.join(' '),
    })),
    ...verifiedCompetitors.map((item) => ({
      title: item.title,
      description: item.description,
      breadcrumbs: ['Compare'],
      content: [
        item.intro,
        item.whenToChooseThem,
        item.whenToChooseDurabull,
        ...item.rows.map((row) => `${row.feature}: ${row.competitor}`),
      ].join(' '),
      url: `/compare/${item.slug}`,
      keywords: item.keywords.join(' '),
    })),
  ]
  const simpleApi = createSearchAPI('simple', { indexes: simpleIndexes })
  await writeFile(
    resolve(outputRoot, 'search-index.json'),
    JSON.stringify(await simpleApi.export()),
    'utf8'
  )
  console.log(
    `[marketing] search indexes generated (${advancedIndexes.length} docs, ${simpleIndexes.length} total)`
  )
}

async function run(args: string[], cwd: string) {
  const child = Bun.spawn(args, { cwd, stdout: 'inherit', stderr: 'inherit' })
  if (await child.exited) throw new Error(`Failed: ${args.join(' ')}`)
}

async function main() {
  const skipUi = process.argv.includes('--skip-ui')
  await rm(outputRoot, { recursive: true, force: true })
  await mkdir(outputRoot, { recursive: true })

  // 1. Copy static marketing assets and shared dashboard fonts
  await cp(resolve(webRoot, 'public-marketing'), outputRoot, { recursive: true })
  await cp(resolve(webRoot, 'public/fonts'), resolve(outputRoot, 'fonts'), { recursive: true })

  // 2. Copy production MCP Queue Explorer app bundle
  const mcpBundleSource = resolve(repoRoot, 'packages/mcp/src/apps/dashboard.generated.txt')
  await Bun.write(resolve(outputRoot, 'mcp-app.html'), Bun.file(mcpBundleSource))

  // 3. Build search indexes, llms.txt, llms-full.txt, sitemap.xml, and editorial OG PNGs
  const docPages = await loadDocPages()
  const meta = JSON.parse(await readFile(resolve(docsRoot, 'meta.json'), 'utf8')) as {
    pages: string[]
  }
  const metaSections = parseMetaSections(meta.pages)
  await generateSearchIndexes(docPages)
  await writeFile(resolve(outputRoot, 'llms.txt'), buildLlmsTxt(docPages, metaSections), 'utf8')
  await writeFile(
    resolve(outputRoot, 'llms-full.txt'),
    buildLlmsFullTxt(docPages, metaSections),
    'utf8'
  )
  await writeFile(resolve(outputRoot, 'sitemap.xml'), buildSitemapXml(docPages), 'utf8')
  await generateEditorialImages(outputRoot)

  // 4. Build Storybook UI catalog into /ui/
  if (!skipUi) {
    await run(['bun', 'run', 'build:marketing'], resolve(repoRoot, 'apps/storybook'))
  }

  console.log(`[marketing] public assets ready in ${outputRoot}`)
}

main().catch((error) => {
  console.error('[marketing] failed to prepare public assets')
  console.error(error)
  process.exit(1)
})
