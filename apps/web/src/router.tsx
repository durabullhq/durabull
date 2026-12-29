import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createRouter } from '@tanstack/react-router'
import { isRoleDenial, isSettledError, isUnreachableDenial } from './lib/api'
import { isStartBuild } from './lib/start-config'
import { handleUnauthorized, isUnauthorizedError } from './lib/unauthorized'
import { marketingRewrite } from './marketing/lib/hosts'
import { routeTree } from './routeTree.gen'

function isRedisConnectivityError(error: unknown): boolean {
  if (!(error instanceof Error)) return false

  const message = error.message.toLowerCase()
  const status =
    'status' in error && typeof (error as { status?: unknown }).status === 'number'
      ? (error as { status: number }).status
      : null

  return (
    status === 503 ||
    status === 504 ||
    message.includes('unable to connect to redis') ||
    message.includes('redis connection unavailable') ||
    message.includes('failed to connect to redis') ||
    message.includes('allowlist') ||
    message.includes('request timed out')
  )
}

/** Delay that folds a burst of mutations (bulk actions) into one plan refresh. */
const PLAN_REFRESH_DELAY_MS = 400

export function getRouter({ basepath }: { basepath?: string } = {}) {
  // Creating, deleting, enabling or disabling a resource changes plan usage
  // and what the plan pauses. Mutations that can do that carry
  // PLAN_USAGE_META; after one succeeds every gate and badge is refreshed.
  // Invoices are left alone: they are read from Stripe.
  let planRefresh: ReturnType<typeof setTimeout> | null = null
  const refreshPlanState = () => {
    if (planRefresh) clearTimeout(planRefresh)
    planRefresh = setTimeout(() => {
      planRefresh = null
      void queryClient.invalidateQueries({
        predicate: (query) => query.queryKey[0] === 'billing' && query.queryKey[2] !== 'invoices',
      })
    }, PLAN_REFRESH_DELAY_MS)
  }

  // Shows the suspension, and the way to end it, in place of the failed page.
  const refreshConnections = (error: unknown) => {
    if (!isUnreachableDenial(error)) return
    // Exact: what is stored below this key asks the same connection, and would be refused again.
    void queryClient.invalidateQueries({ queryKey: ['connections'], exact: true })
  }

  const queryClient: QueryClient = new QueryClient({
    queryCache: new QueryCache({ onError: refreshConnections }),
    mutationCache: new MutationCache({
      onSuccess: (_data, _variables, _context, mutation) => {
        if (mutation.meta?.affectsPlanUsage) refreshPlanState()
      },
      onError: (error) => {
        refreshConnections(error)
        // The role changed after the page loaded: refetch it, so the controls
        // that were just refused go away.
        if (isRoleDenial(error)) void queryClient.invalidateQueries()
      },
    }),
    defaultOptions: {
      queries: {
        staleTime: 5000,
        retry: (failureCount, error) => {
          // Don't retry on 401 errors
          if (isUnauthorizedError(error)) {
            handleUnauthorized(error)
            return false
          }

          // A paused seat or connection, or a plan denial, will not change on retry.
          if (isSettledError(error)) {
            return false
          }

          // Surface Redis connectivity issues immediately so the UI shows clear feedback quickly.
          if (isRedisConnectivityError(error)) {
            return false
          }

          // Default retry behavior for other errors
          return failureCount < 3
        },
      },
      mutations: {
        retry: false,
        onError: (error) => {
          // Handle 401 errors in mutations
          if (isUnauthorizedError(error)) {
            handleUnauthorized(error)
          }
        },
      },
    },
  })

  const router = createRouter({
    routeTree,
    context: { queryClient },
    defaultPreload: 'intent',
    ...(basepath ? { basepath } : {}),
    ...(isStartBuild ? { rewrite: marketingRewrite, trailingSlash: 'preserve' as const } : {}),
    Wrap: ({ children }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    ),
  })

  return router
}

declare module '@tanstack/react-router' {
  interface Register {
    router: ReturnType<typeof getRouter>
  }
}
