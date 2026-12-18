import { createFileRoute, notFound } from '@tanstack/react-router'
import { ArticlePage } from '@/marketing/components/compare/article-page'
import { getArticle } from '@/marketing/lib/compare/articles'
import { blogArticleMetadata } from '@/marketing/lib/dynamic-metadata'
import { marketingHead } from '@/marketing/lib/metadata'

function BlogArticleRoute() {
  const { slug } = Route.useLoaderData()
  const article = getArticle(slug)
  if (!article) throw notFound()
  return <ArticlePage article={article} />
}

export const Route = createFileRoute('/~marketing/blog/$slug')({
  ssr: true,
  loader: ({ params }) => {
    const article = getArticle(params.slug)
    if (!article) throw notFound()
    return { slug: params.slug, metadata: blogArticleMetadata(article) }
  },
  head: ({ loaderData }) => (loaderData ? marketingHead(loaderData.metadata) : {}),
  component: BlogArticleRoute,
})
