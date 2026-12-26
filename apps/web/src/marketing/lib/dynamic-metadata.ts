import type { Article, Competitor } from '@/marketing/lib/compare/types'
import { editorialImagePath } from '@/marketing/lib/compare/editorial'
import type { MarketingMetadata } from '@/marketing/lib/metadata'
import { createAbsoluteMetadata } from '@/marketing/lib/seo'

export function blogArticleMetadata(article: Article): MarketingMetadata {
  return createAbsoluteMetadata(
    {
      title: article.title,
      description: article.description,
      ogImage: editorialImagePath('blog', article.slug),
      publishedTime: article.datePublished,
      modifiedTime: article.dateModified ?? article.datePublished,
      keywords: article.keywords,
      ogType: 'article',
    },
    `/blog/${article.slug}`
  )
}

export function compareMetadata(competitor: Competitor): MarketingMetadata {
  return createAbsoluteMetadata(
    {
      title: competitor.title,
      description: competitor.description,
      ogImage: editorialImagePath('compare', competitor.slug),
      noIndex: competitor.researchStatus === 'limited',
      keywords: competitor.keywords,
    },
    `/compare/${competitor.slug}`
  )
}

export function alternativesMetadata(competitor: Competitor): MarketingMetadata {
  return createAbsoluteMetadata(
    {
      title: competitor.alternativesTitle ?? `${competitor.name} alternatives`,
      description:
        competitor.alternativesDescription ??
        `Alternatives to ${competitor.name}, with Durabull first when you need BullMQ discovery and MCP.`,
      ogImage: editorialImagePath('alternatives', competitor.slug),
      noIndex: competitor.researchStatus === 'limited',
      keywords: [...competitor.keywords, `${competitor.name} alternatives`],
    },
    `/alternatives/${competitor.slug}`
  )
}

export function documentationPageMetadata(page: {
  url: string
  data: { title: string; description?: string }
}): MarketingMetadata {
  return {
    title: `${page.data.title} | Durabull Documentation`,
    description: page.data.description,
    alternates: {
      canonical: page.url,
    },
  }
}
