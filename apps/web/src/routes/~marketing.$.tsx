import { getMarketingMetadata, MarketingPage } from 'virtual:durabull-marketing'
import { createFileRoute, notFound } from '@tanstack/react-router'
import { marketingHead } from '../../marketing/metadata'
export const Route = createFileRoute('/~marketing/$')({
  ssr: true,
  loader: async ({ params }) => {
    const path = '/' + (params._splat ?? '').replace(/\/$/, '')
    const metadata = await getMarketingMetadata(path)
    if (!metadata) throw notFound()
    return { path, metadata }
  },
  head: ({ loaderData }) => (loaderData ? marketingHead(loaderData.metadata) : {}),
  component: () => {
    const { path } = Route.useLoaderData()
    return <MarketingPage path={path} />
  },
})
