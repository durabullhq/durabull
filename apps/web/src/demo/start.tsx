import { RouterProvider } from '@tanstack/react-router'
import { type CSSProperties, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { DemoBanner } from '@/components/demo-banner'
import { DEMO_PATH, rememberDemoOrigin } from '@/lib/demo'
import { getRouter } from '@/router'
import { createDemoApi } from './api'
import { DEMO_ORG_SLUG } from './fixtures'

/**
 * Cuts this page off from the server and from what the visitor has saved. The
 * demo is its own page load, so nothing here can reach the real dashboard.
 */
export function isolatePage(handle: (request: Request) => Promise<Response>): void {
  const answer = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request =
      input instanceof Request ? input : new Request(new URL(input, window.location.href), init)
    const url = new URL(request.url)
    if (url.origin === window.location.origin && url.pathname.startsWith('/api/')) {
      return handle(request)
    }
    throw new TypeError('The demo does not use the network')
  }
  window.fetch = answer as typeof fetch

  const saved = createMemoryStorage()
  try {
    const theme = window.localStorage.getItem('durabull-theme')
    if (theme) saved.setItem('durabull-theme', theme)
  } catch {
    // Storage is blocked: the default theme applies.
  }
  Object.defineProperty(window, 'localStorage', { configurable: true, value: saved })
}

function createMemoryStorage(): Storage {
  const items = new Map<string, string>()
  return {
    get length() {
      return items.size
    },
    clear: () => items.clear(),
    getItem: (key) => items.get(key) ?? null,
    key: (index) => [...items.keys()][index] ?? null,
    removeItem: (key) => void items.delete(key),
    setItem: (key, value) => void items.set(key, String(value)),
  }
}

export function startDemo(rootElement: HTMLElement) {
  try {
    rememberDemoOrigin(window.location, window.sessionStorage)
  } catch {
    // Storage is blocked: the banner offers what a new visitor gets.
  }
  // Everything to see belongs to one organization. Other addresses, such as the
  // sign-in form, would ask for something the demo cannot use.
  if (!`${window.location.pathname}/`.startsWith(`${DEMO_PATH}/${DEMO_ORG_SLUG}/`)) {
    window.history.replaceState(null, '', DEMO_PATH)
  }
  isolatePage(createDemoApi())
  document.title = 'Demo data · Durabull'

  const root = createRoot(rootElement)
  root.render(
    <StrictMode>
      <div
        className="flex h-screen flex-col bg-background"
        style={{ '--app-height': '100%' } as CSSProperties}
      >
        <DemoBanner />
        <div className="min-h-0 flex-1 overflow-hidden">
          <RouterProvider router={getRouter({ basepath: DEMO_PATH })} />
        </div>
      </div>
    </StrictMode>
  )
  return root
}
