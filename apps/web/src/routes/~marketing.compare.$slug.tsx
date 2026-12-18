import { createFileRoute, notFound } from '@tanstack/react-router'
import { VsPage } from '@/marketing/components/compare/vs-page'
import { getCompetitor } from '@/marketing/lib/compare/catalog'
import { compareMetadata } from '@/marketing/lib/dynamic-metadata'
import { marketingHead } from '@/marketing/lib/metadata'

function CompareSlugRoute() {
  const { slug } = Route.useLoaderData()
  const competitor = getCompetitor(slug)
  if (!competitor) throw notFound()
  return <VsPage competitor={competitor} />
}

export const Route = createFileRoute('/~marketing/compare/$slug')({
  ssr: true,
  loader: ({ params }) => {
    const competitor = getCompetitor(params.slug)
    if (!competitor) throw notFound()
    return { slug: params.slug, metadata: compareMetadata(competitor) }
  },
  head: ({ loaderData }) => (loaderData ? marketingHead(loaderData.metadata) : {}),
  component: CompareSlugRoute,
})
