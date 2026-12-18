/// <reference types="vite/client" />

import type { QueryClient } from '@tanstack/react-query'
import { ClientOnly, createRootRouteWithContext, Outlet, useMatches } from '@tanstack/react-router'
import { DashboardRoot } from '@/components/dashboard-root'
import { dashboardHead, isStartBuild } from '@/lib/start-config'
import { StartShell } from '../start-shell'

function RootComponent() {
  const marketing = useMatches({
    select: (matches) => matches.some((match) => match.routeId.startsWith('/~marketing')),
  })
  if (marketing) return <Outlet />
  if (isStartBuild)
    return (
      <ClientOnly>
        <DashboardRoot />
      </ClientOnly>
    )
  return <DashboardRoot />
}

export const Route = createRootRouteWithContext<{
  queryClient: QueryClient
}>()({
  component: RootComponent,
  ...(isStartBuild
    ? {
        ssr: true,
        shellComponent: StartShell,
        head: ({ matches }) =>
          matches.some((match) => match.routeId.startsWith('/~marketing')) ? {} : dashboardHead(),
      }
    : {}),
})
