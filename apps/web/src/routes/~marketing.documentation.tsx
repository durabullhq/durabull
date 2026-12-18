import { createFileRoute, Outlet } from '@tanstack/react-router'
import { DocumentationLayout } from '@/marketing/components/docs-layout'
import docsStyles from '@/marketing/styles/docs.css?url'

function DocumentationLayoutRoute() {
  return (
    <DocumentationLayout>
      <Outlet />
    </DocumentationLayout>
  )
}

export const Route = createFileRoute('/~marketing/documentation')({
  ssr: true,
  head: () => ({
    links: [{ rel: 'stylesheet', href: docsStyles }],
  }),
  component: DocumentationLayoutRoute,
})
