import { createFileRoute, notFound } from '@tanstack/react-router'
import { AlternativesPage } from '@/marketing/components/compare/alternatives-page'
import { getCompetitor } from '@/marketing/lib/compare/catalog'
import { alternativesMetadata } from '@/marketing/lib/dynamic-metadata'
import { marketingHead } from '@/marketing/lib/metadata'

function AlternativesSlugRoute() {
  const { slug } = Route.useLoaderData()
  const competitor = getCompetitor(slug)
  if (!competitor?.alternativesPage) throw notFound()
  return <AlternativesPage competitor={competitor} />
}

export const Route = createFileRoute('/~marketing/alternatives/$slug')({
  ssr: true,
  loader: ({ params }) => {
    const competitor = getCompetitor(params.slug)
    if (!competitor?.alternativesPage) throw notFound()
    return { slug: params.slug, metadata: alternativesMetadata(competitor) }
  },
  head: ({ loaderData }) => (loaderData ? marketingHead(loaderData.metadata) : {}),
  component: AlternativesSlugRoute,
})
