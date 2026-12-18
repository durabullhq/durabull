import { createFileRoute, Outlet } from '@tanstack/react-router'
import { DocumentationLayout } from '@/marketing/components/docs-layout'

function DocumentationLayoutRoute() {
  return (
    <DocumentationLayout>
      <Outlet />
    </DocumentationLayout>
  )
}

export const Route = createFileRoute('/~marketing/documentation')({
  ssr: true,
  component: DocumentationLayoutRoute,
})
