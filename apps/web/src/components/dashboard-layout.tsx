import { Navigate, Outlet, useLocation, useParams } from '@tanstack/react-router'
import { Loader2 } from 'lucide-react'
import { useState } from 'react'
import { AppSidebar } from '@/components/app-sidebar'
import { AppTopBar, AppTopBarProvider } from '@/components/app-top-bar'
import { CommandPaletteProvider } from '@/components/command-palette'
import { ElectronTitleBarDragStrip } from '@/components/electron-title-bar-drag-strip'
import { LiveDemo } from '@/components/live-demo'
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet'
import { useAppConfig } from '@/hooks/use-app-config'
import { useAppMode } from '@/hooks/use-app-mode'
import { useAuth } from '@/hooks/use-auth'
import { type Organization, useOrganizations } from '@/hooks/use-organization'
import { usePageViewTracking } from '@/hooks/use-page-view-tracking'
import { SESSION_KEYS, type SessionWithActiveOrganization } from '@/lib/session-keys'

// Public routes that don't require authentication (auth-related only)
const PUBLIC_ROUTES = ['/login', '/signup', '/auth-error', '/consent']

// Check if a path matches an invite route pattern
const isInviteRoute = (pathname: string) => pathname.startsWith('/invite/')

// Routes that require authentication but not an active organization
const ORG_SETUP_ROUTES = ['/setup-organization']

/**
 * Hook to get the current organization slug.
 * First checks route params, then falls back to active organization from session.
 * This ensures org-scoped links work even on routes outside /$orgSlug (e.g., /settings).
 */
function useCurrentOrgSlug(): string | undefined {
  const params = useParams({ strict: false })
  const { session } = useAuth()
  const { data: organizations } = useOrganizations()

  const paramsOrgSlug = (params as { orgSlug?: string }).orgSlug
  if (paramsOrgSlug) return paramsOrgSlug

  const activeOrgId = (session as SessionWithActiveOrganization)?.[
    SESSION_KEYS.ACTIVE_ORGANIZATION_ID
  ]
  if (activeOrgId && organizations) {
    const activeOrg = organizations.find((org: Organization) => org.id === activeOrgId)
    if (activeOrg) return activeOrg.slug
  }

  return undefined
}

export function DashboardLayout() {
  const { config } = useAppConfig()
  if (!config.demo) return <Dashboard />
  return (
    <LiveDemo demo={config.demo}>
      <Dashboard />
    </LiveDemo>
  )
}

function Dashboard() {
  const { user, isLoading, isAuthenticated } = useAuth()
  const { isAuthless } = useAppMode()
  const location = useLocation()
  const [mobileNavOpen, setMobileNavOpen] = useState(false)
  const orgSlug = useCurrentOrgSlug()

  usePageViewTracking()

  const { isLoading: orgsLoading } = useOrganizations()

  const isPublicRoute =
    PUBLIC_ROUTES.includes(location.pathname) || isInviteRoute(location.pathname)
  const isOrgSetupRoute = ORG_SETUP_ROUTES.includes(location.pathname)

  if (isPublicRoute || isOrgSetupRoute) {
    return <Outlet />
  }

  if (isLoading || (isAuthenticated && orgsLoading)) {
    return (
      <div className="flex min-h-screen flex-col bg-background">
        <ElectronTitleBarDragStrip />
        <div className="flex flex-1 flex-col items-center justify-center">
          <div className="flex flex-col items-center gap-3">
            <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
            <p className="text-[13px] text-muted-foreground">Loading…</p>
          </div>
        </div>
      </div>
    )
  }

  if (!isAuthenticated && !isAuthless) {
    const returnTo = `${location.pathname}${location.searchStr ?? ''}`
    return (
      <Navigate
        to="/login"
        search={location.pathname === '/' ? {} : { redirect: returnTo }}
        replace
      />
    )
  }

  const displayUser = {
    name: user?.name ?? 'User',
    email: user?.email ?? '',
    avatar: user?.image ?? '',
  }

  return (
    <AppTopBarProvider>
      <CommandPaletteProvider orgSlug={orgSlug}>
        <div className="flex h-[var(--app-height,100vh)] overflow-hidden bg-background">
          <aside className="hidden w-60 shrink-0 border-r md:block">
            <AppSidebar orgSlug={orgSlug} user={displayUser} />
          </aside>

          <main className="flex min-w-0 flex-1 flex-col overflow-hidden">
            <AppTopBar onOpenMobileNav={() => setMobileNavOpen(true)} />
            <div className="min-h-0 flex-1 overflow-auto has-[[data-stable-scrollbar]]:[scrollbar-gutter:stable]">
              <div className="h-full p-4 md:p-5">
                <Outlet />
              </div>
            </div>
          </main>

          <Sheet open={mobileNavOpen} onOpenChange={setMobileNavOpen}>
            <SheetContent side="left" className="h-full w-72 overflow-hidden p-0">
              <SheetTitle className="sr-only">Navigation Menu</SheetTitle>
              <AppSidebar
                orgSlug={orgSlug}
                user={displayUser}
                variant="sheet"
                onNavigate={() => setMobileNavOpen(false)}
              />
            </SheetContent>
          </Sheet>
        </div>
      </CommandPaletteProvider>
    </AppTopBarProvider>
  )
}
