import { ArrowUpRight } from 'lucide-react'
import { MarketingLink as Link } from '@/marketing/components/link'
import { articlePath } from '@/marketing/lib/compare/articles'
import { readingMinutes } from '@/marketing/lib/compare/editorial'
import type { Article } from '@/marketing/lib/compare/types'
import { ArticleArt } from './editorial'

export function GuideCard({
  article,
  index = 0,
  featured = false,
  headingLevel = 2,
}: {
  article: Article
  index?: number
  featured?: boolean
  headingLevel?: 2 | 3
}) {
  const Heading = headingLevel === 3 ? 'h3' : 'h2'
  return (
    <Link href={articlePath(article.slug)} className={featured ? 'featured-guide' : 'guide-card'}>
      <ArticleArt variant={index} />
      <div className="guide-card-content">
        <span className="editorial-eyebrow">
          {featured ? 'Start here / ' : ''}
          {article.category}
        </span>
        <Heading>{article.title}</Heading>
        <p>{article.description}</p>
        <span className="guide-card-meta">
          <span>
            {readingMinutes(article)} min read · {article.sources?.length ?? 0} sources
          </span>
          <ArrowUpRight size={16} aria-hidden />
        </span>
      </div>
    </Link>
  )
}
