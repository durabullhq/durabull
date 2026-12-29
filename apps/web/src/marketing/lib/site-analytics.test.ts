import posthog from 'posthog-js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('posthog-js', () => ({ default: { init: vi.fn(), capture: vi.fn() } }))

const configured = { posthogKey: 'phc_example', gaMeasurementId: 'G-EXAMPLE' }
const tag = () => document.getElementById('durabull-google-analytics') as HTMLScriptElement | null

/** A fresh module per test, because analytics start at most once per page. */
async function open(hostname: string, answer: () => Response) {
  const ask = vi.fn(async () => answer())
  vi.stubGlobal('fetch', ask)
  const { captureOnSite, posthogReady, startSiteAnalytics } = await import('./site-analytics')
  const ready = vi.fn()
  void posthogReady.then(ready)
  captureOnSite('demo_opened', { demo_kind: 'live' })
  expect(posthog.capture).not.toHaveBeenCalled()
  await startSiteAnalytics(hostname)
  return { ask, ready, startSiteAnalytics }
}

describe('analytics of the public site', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.stubEnv('PUBLIC_SITE_URL', 'https://durabull.io')
    vi.stubEnv('PUBLIC_WEB_APP_URL', 'https://app.durabull.io')
    vi.mocked(posthog.init).mockClear()
    vi.mocked(posthog.capture).mockClear()
    tag()?.remove()
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  })

  it('starts once, with what the server is configured for', async () => {
    const { ask, ready, startSiteAnalytics } = await open('durabull.io', () =>
      Response.json(configured)
    )
    await startSiteAnalytics('durabull.io')
    expect(ask).toHaveBeenCalledExactlyOnceWith('/api/site-config')
    expect(ready).toHaveBeenCalledOnce()
    // Clicked before PostHog had started.
    expect(posthog.capture).toHaveBeenCalledExactlyOnceWith('demo_opened', { demo_kind: 'live' })
    expect(posthog.init).toHaveBeenCalledExactlyOnceWith(
      'phc_example',
      expect.objectContaining({ api_host: 'https://app.durabull.io/ingest' })
    )
    expect(tag()?.src).toBe('https://www.googletagmanager.com/gtag/js?id=G-EXAMPLE')
  })

  it('starts nothing when nothing is configured or the server does not answer', async () => {
    const { ready } = await open('durabull.io', () =>
      Response.json({ posthogKey: null, gaMeasurementId: null })
    )
    expect(ready).not.toHaveBeenCalled()
    vi.resetModules()
    await open('durabull.io', () => new Response('Not found', { status: 404 }))
    vi.resetModules()
    await open('durabull.io', () => {
      throw new TypeError('offline')
    })
    expect(posthog.init).not.toHaveBeenCalled()
    expect(posthog.capture).not.toHaveBeenCalled()
    expect(tag()).toBeNull()
  })

  it('does not even ask on previews and local copies', async () => {
    for (const hostname of ['localhost', 'beta.durabull.io', 'preview.onrender.com']) {
      vi.resetModules()
      const { ask } = await open(hostname, () => Response.json(configured))
      expect(ask, hostname).not.toHaveBeenCalled()
    }
  })
})
