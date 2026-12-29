import { isOpeningLiveDemo } from '@/lib/live-demo'

export function isUnauthorizedError(error: unknown): boolean {
  return error instanceof Error && 'status' in error && (error as { status: number }).status === 401
}

/** The session is over: signing in again is the only way on. */
export function handleUnauthorized(error?: unknown) {
  if (typeof window === 'undefined') return
  if ((error as { code?: unknown } | undefined)?.code === 'demo_ended') {
    // Leaving now would lose the answer with the new visit.
    if (isOpeningLiveDemo()) return
    // Nobody can sign in to the live demo. Its start page offers a new one.
    if (window.location.pathname !== '/') window.location.href = '/?demo=ended'
    return
  }
  // Clear any cached auth state and redirect to login
  if (window.location.pathname !== '/login' && window.location.pathname !== '/signup') {
    window.location.href = '/login'
  }
}
