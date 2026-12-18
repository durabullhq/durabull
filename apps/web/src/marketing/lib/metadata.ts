export interface MarketingMetadata {
  title?: string | { absolute?: string; default?: string }
  description?: string
  keywords?: string[] | string
  robots?:
    | string
    | { index?: boolean; follow?: boolean; googleBot?: Record<string, string | boolean> }
  alternates?: { canonical?: string }
  openGraph?: {
    title?: string
    description?: string
    url?: string
    siteName?: string
    type?: string
    images?: Array<string | { url: string; width?: number; height?: number; alt?: string }>
    publishedTime?: string
    modifiedTime?: string
    authors?: string[]
  }
  twitter?: { card?: string; title?: string; description?: string; images?: string[] }
}

const siteTitle = 'Durabull — Agentic operations for BullMQ'
const siteDescription =
  'Monitor, debug, and operate BullMQ queues from one dashboard, or from Claude, ChatGPT, Cursor, and any MCP client through Durabull MCP.'
const absolute = (value: string) => new URL(value, 'https://durabull.io').href
const defaultKeywords = [
  'BullMQ',
  'Redis',
  'queue',
  'job queue',
  'background jobs',
  'admin dashboard',
  'monitoring',
  'Node.js',
]

export function marketingHead(input: MarketingMetadata) {
  const metadata: MarketingMetadata = {
    ...input,
    keywords: input.keywords ?? defaultKeywords,
    openGraph: input.openGraph ?? {
      title: siteTitle,
      description: siteDescription,
      url: 'https://durabull.io/',
      siteName: 'Durabull',
      type: 'website',
      images: [
        { url: 'https://durabull.io/og-image.png', width: 1200, height: 630, alt: siteTitle },
      ],
    },
    twitter: input.twitter ?? {
      card: 'summary_large_image',
      title: siteTitle,
      description: siteDescription,
      images: ['https://durabull.io/og-image.png'],
    },
  }
  const meta: Array<
    { title: string } | { name: string; content: string } | { property: string; content: string }
  > = []
  const title =
    typeof metadata.title === 'string'
      ? `${metadata.title} | Durabull`
      : (metadata.title?.absolute ??
        metadata.title?.default ??
        'Durabull — Agentic operations for BullMQ')
  meta.push({ title })
  const named = (name: string, content: unknown) => {
    if (content !== undefined) meta.push({ name, content: String(content) })
  }
  const property = (name: string, content: unknown) => {
    if (content !== undefined) meta.push({ property: name, content: String(content) })
  }
  named('author', 'Durabull')
  named('creator', 'Durabull')
  named('description', metadata.description)
  named(
    'keywords',
    Array.isArray(metadata.keywords) ? metadata.keywords.join(',') : metadata.keywords
  )
  const robots = metadata.robots
  named(
    'robots',
    typeof robots === 'string'
      ? robots
      : robots
        ? [
            robots.index === false ? 'noindex' : 'index',
            robots.follow === false ? 'nofollow' : 'follow',
          ].join(', ')
        : undefined
  )
  if (typeof robots === 'object' && robots.googleBot)
    named(
      'googlebot',
      Object.entries(robots.googleBot)
        .map(([k, v]) => `${k}:${v}`)
        .join(', ')
    )
  const og = metadata.openGraph
  if (og) {
    for (const key of ['title', 'description', 'url', 'type'] as const)
      property(`og:${key}`, og[key])
    property('og:site_name', og.siteName)
    for (const image of og.images ?? []) {
      property('og:image', absolute(typeof image === 'string' ? image : image.url))
      if (typeof image !== 'string')
        for (const key of ['width', 'height', 'alt'] as const)
          property(`og:image:${key}`, image[key])
    }
    property('article:published_time', og.publishedTime)
    property('article:modified_time', og.modifiedTime)
    for (const author of og.authors ?? []) property('article:author', author)
  }
  if (metadata.twitter) {
    for (const key of ['card', 'title', 'description'] as const)
      named(`twitter:${key}`, metadata.twitter[key])
    for (const image of metadata.twitter.images ?? []) named('twitter:image', absolute(image))
  }
  return {
    meta,
    links: metadata.alternates?.canonical
      ? [
          {
            rel: 'canonical',
            href: absolute(metadata.alternates.canonical).replace(/([^/])$/, '$1/'),
          },
        ]
      : [],
  }
}
