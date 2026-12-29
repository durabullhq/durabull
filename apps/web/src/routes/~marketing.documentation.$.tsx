import { createFileRoute, notFound } from '@tanstack/react-router'
import mdxComponents from 'fumadocs-ui/mdx'
import { DocsBody, DocsDescription, DocsPage, DocsTitle } from 'fumadocs-ui/page'
import { getDocumentationPage } from '@/marketing/lib/docs-source'
import { documentationPageMetadata } from '@/marketing/lib/dynamic-metadata'
import { marketingHead } from '@/marketing/lib/metadata'

function parseDocSlugs(splat: string | undefined): string[] {
  return (splat ?? '').replace(/\/$/, '').split('/').filter(Boolean)
}

function DocumentationSlugRoute() {
  const { slugs } = Route.useLoaderData()
  const page = getDocumentationPage(slugs)
  if (!page) throw notFound()
  const Body = page.data.body
  return (
    <DocsPage toc={page.data.toc} full={page.data.full}>
      <DocsTitle>{page.data.title}</DocsTitle>
      <DocsDescription>{page.data.description}</DocsDescription>
      <DocsBody>
        <Body components={mdxComponents} />
      </DocsBody>
    </DocsPage>
  )
}

export const Route = createFileRoute('/~marketing/documentation/$')({
  ssr: true,
  loader: ({ params }) => {
    const slugs = parseDocSlugs(params._splat)
    const page = getDocumentationPage(slugs)
    if (!page) throw notFound()
    return { slugs, metadata: documentationPageMetadata(page) }
  },
  head: ({ loaderData }) => (loaderData ? marketingHead(loaderData.metadata) : {}),
  component: DocumentationSlugRoute,
})
