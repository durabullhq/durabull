import { act, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createDemoApi } from './api'
import { isolatePage, startDemo } from './start'

// The dashboard's build swaps the route tree the same way (vite.config.ts).
vi.mock('@/routeTree.gen', () => import('@/routeTree.spa.gen'))

// These tests run the real route tree and components on the demo. The spy is in
// place before any module loads, because clients may keep the fetch they find then.
const network = vi.hoisted(() => {
  const spy = vi.fn(async () => new Response('null'))
  window.fetch = spy as unknown as typeof fetch
  return spy
})
let realStorage: Storage
let stop: (() => void) | undefined

beforeEach(() => {
  realStorage = window.localStorage
  realStorage.clear()
  window.fetch = network as unknown as typeof fetch
  window.matchMedia ??= ((query: string) => ({
    matches: false,
    media: query,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  })) as unknown as typeof window.matchMedia
})

// jsdom has neither, and the pages only use them to load more and to scroll up.
vi.stubGlobal(
  'IntersectionObserver',
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
)
window.scrollTo = () => {}

afterEach(() => {
  act(() => stop?.())
  stop = undefined
  Object.defineProperty(window, 'localStorage', { configurable: true, value: realStorage })
  window.sessionStorage.clear()
  document.body.innerHTML = ''
  vi.clearAllMocks()
})

function open(path: string) {
  window.history.replaceState(null, '', path)
  const element = document.createElement('div')
  document.body.append(element)
  act(() => {
    const root = startDemo(element)
    stop = () => root.unmount()
  })
}

const wait = { timeout: 20_000 }
const QUEUES = '/~demo/acme/c/demo-redis/queues'

describe('the page the demo runs in', () => {
  it('answers API requests itself and lets nothing out', async () => {
    isolatePage(createDemoApi())
    expect((await fetch('/api/app/config')).status).toBe(200)
    expect((await fetch('/api/nothing-like-this')).status).toBe(404)
    await expect(fetch('https://api.github.com/repos')).rejects.toThrow('does not use the network')
    await expect(fetch('/ingest/e')).rejects.toThrow('does not use the network')
    expect(network).not.toHaveBeenCalled()
  })

  it('starts with the chosen theme and saves nothing', () => {
    realStorage.setItem('durabull-theme', 'dark')
    realStorage.setItem('last-organization', 'acme')
    isolatePage(createDemoApi())
    expect(window.localStorage.getItem('durabull-theme')).toBe('dark')
    expect(window.localStorage.getItem('last-organization')).toBeNull()
    window.localStorage.setItem('durabull-theme', 'light')
    window.localStorage.setItem('current', 'demo-org')
    expect(realStorage.getItem('durabull-theme')).toBe('dark')
    expect(realStorage.getItem('current')).toBeNull()
  })
})

describe('the dashboard in the demo', () => {
  it('opens on queues, under a banner that leads to sign-up', async () => {
    open('/~demo')
    expect(await screen.findByText('email:receipts', {}, wait)).toBeInTheDocument()
    expect(window.location.pathname).toMatch(/^\/~demo\/acme/)
    const banner = within(screen.getByRole('region', { name: 'Demo' }))
    expect(banner.getByText('Demo data')).toBeInTheDocument()
    expect(banner.getByRole('link', { name: 'Sign up' })).toHaveAttribute('href', '/signup')
    expect(network).not.toHaveBeenCalled()
    expect(realStorage).toHaveLength(0)
  }, 30_000)

  it.each([
    '/~demo/login',
    '/~demo/setup-organization',
    '/~demo/other/alerts',
    '/~demo/acmed',
  ])('opens its own organization instead of %s', async (path) => {
    open(path)
    expect(await screen.findByText('email:receipts', {}, wait)).toBeInTheDocument()
    expect(window.location.pathname).toMatch(/^\/~demo\/acme/)
    expect(screen.queryByLabelText('Password')).not.toBeInTheDocument()
  }, 30_000)

  it('leads someone signed in back to connecting their own Redis', async () => {
    open('/~demo?org=initech')
    const banner = within(await screen.findByRole('region', { name: 'Demo' }, wait))
    expect(banner.getByRole('link', { name: 'Connect your Redis' })).toHaveAttribute(
      'href',
      '/initech/connections?create=1'
    )
    expect(banner.getByRole('link', { name: 'Exit demo' })).toHaveAttribute('href', '/initech')
  }, 30_000)

  it('shows a failed job with its stack trace from a deep link', async () => {
    open(`${QUEUES}/email%3Areceipts/jobs/job-1042`)
    expect((await screen.findAllByText(/HTTP 503/, {}, wait)).length).toBeGreaterThan(0)
    expect((await screen.findAllByText(/email-client\.ts:88/, {}, wait)).length).toBeGreaterThan(0)
    expect(network).not.toHaveBeenCalled()
  }, 30_000)

  it.each([
    ['analytics', '/~demo/acme/c/demo-redis/analytics', /throughput/i],
    ['alerts', '/~demo/acme/c/demo-redis/alerts', /7 receipt deliveries failed/],
    ['workers', '/~demo/acme/c/demo-redis/workers', /worker/i],
    ['schedulers', '/~demo/acme/c/demo-redis/scheduled-jobs', /daily-summary|send-summary/],
    ['organization alerts', '/~demo/acme/alerts', /7 receipt deliveries failed/],
    ['Redis keys', '/~demo/acme/c/demo-redis/redis-keys', /key/i],
    ['settings', '/~demo/acme/settings/connections', /Settings are not part of the demo/],
    ['an unknown job', `${QUEUES}/email%3Areceipts/jobs/nope`, /not found/i],
    ['an unknown queue', `${QUEUES}/nope`, /no queue named|not found/i],
  ])(
    'renders %s',
    async (_name, path, text) => {
      open(path)
      expect((await screen.findAllByText(text, {}, wait)).length).toBeGreaterThan(0)
      expect(network).not.toHaveBeenCalled()
      expect(realStorage).toHaveLength(0)
    },
    30_000
  )

  it('retries a job in memory', async () => {
    open(`${QUEUES}/email%3Areceipts/jobs/job-1042`)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Retry Job' }, wait))
    const dialog = within(await screen.findByRole('dialog', {}, wait))
    await user.click(dialog.getAllByRole('button', { name: /retry/i }).at(-1) as HTMLElement)
    // The page refreshes by itself while the made-up worker picks the job up.
    expect((await screen.findAllByText('Completed', {}, wait)).length).toBeGreaterThan(0)
    expect(network).not.toHaveBeenCalled()
  }, 30_000)
})
