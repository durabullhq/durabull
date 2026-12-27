export function isUnauthorizedError(error: unknown): boolean {
  return error instanceof Error && 'status' in error && (error as { status: number }).status === 401
}

/** The session is over: signing in again is the only way on. */
export function handleUnauthorized() {
  if (typeof window === 'undefined') return
  // Clear any cached auth state and redirect to login
  if (window.location.pathname !== '/login' && window.location.pathname !== '/signup') {
    window.location.href = '/login'
  }
}
