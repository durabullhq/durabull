import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LiveDemo, LiveDemoBanner } from './live-demo'

const mocks = vi.hoisted(() => ({
  trackEvent: vi.fn(),
  auth: { isAuthenticated: true, isLoading: false },
  location: { pathname: '/shop', searchStr: '' },
  openLiveDemo: vi.fn(),
  keepLiveDemo: vi.fn(),
  connectLiveDemoAgent: vi.fn(),
}))
vi.mock('@durabull/analytics/browser', () => ({ trackEvent: mocks.trackEvent }))
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => mocks.auth }))
vi.mock('@tanstack/react-router', () => ({
  useLocation: () => mocks.location,
  Navigate: ({ to }: { to: string }) => <div data-testid="sent-to">{to}</div>,
}))
vi.mock('@/components/settings/settings-layout', () => ({
  CopyButton: ({ label }: { label: string }) => <button type="button">Copy {label}</button>,
}))
vi.mock('@/lib/live-demo', async (original) => ({
  ...(await original<typeof import('@/lib/live-demo')>()),
  openLiveDemo: mocks.openLiveDemo,
  keepLiveDemo: mocks.keepLiveDemo,
  connectLiveDemoAgent: mocks.connectLiveDemoAgent,
}))

const MINUTE = 60_000
const demo = () => ({
  endsAt: Date.now() + 95.5 * MINUTE,
  idleMinutes: 30,
  appUrl: 'https://app.example.com',
})

function show(children: ReactNode) {
  return render(<QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>)
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.auth = { isAuthenticated: true, isLoading: false }
  mocks.location = { pathname: '/shop', searchStr: '' }
  mocks.keepLiveDemo.mockResolvedValue(undefined)
  mocks.openLiveDemo.mockReturnValue(new Promise(() => {}))
})
afterEach(() => vi.useRealTimers())

describe('LiveDemo', () => {
  it('shows the dashboard below the banner during a visit', () => {
    show(<LiveDemo demo={demo()}>Queues</LiveDemo>)
    expect(screen.getByText('Queues')).toBeInTheDocument()
    expect(screen.getByText('1 h 35 min left')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Create a free account' })).toHaveAttribute(
      'href',
      'https://app.example.com/signup'
    )
  })

  it('offers a new demo, and never a login, once the visit is over', async () => {
    mocks.auth = { isAuthenticated: false, isLoading: false }
    show(<LiveDemo demo={demo()}>Queues</LiveDemo>)
    expect(screen.queryByText('Queues')).not.toBeInTheDocument()
    expect(screen.getByText('This demo has ended')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Start a new demo' }))
    expect(mocks.openLiveDemo).toHaveBeenCalledOnce()
  })

  it('does not tell a first visitor that something ended', () => {
    mocks.auth = { isAuthenticated: false, isLoading: false }
    mocks.location = { pathname: '/', searchStr: '' }
    show(<LiveDemo demo={demo()}>Queues</LiveDemo>)
    expect(screen.getByRole('button', { name: 'Start the demo' })).toBeInTheDocument()
  })

  it.each([
    '/login',
    '/signup',
    '/setup-organization',
    '/invite/abc',
  ])('leads away from %s, which is about accounts', (pathname) => {
    mocks.location = { pathname, searchStr: '' }
    show(<LiveDemo demo={demo()}>Queues</LiveDemo>)
    expect(screen.getByTestId('sent-to')).toHaveTextContent('/')
    expect(screen.queryByText('Queues')).not.toBeInTheDocument()
  })
})

describe('signing up from the demo', () => {
  const signUp = (where: string) => {
    const link = screen.getByRole('link', { name: 'Create a free account' })
    expect(link).toHaveAttribute('href', 'https://app.example.com/signup')
    link.addEventListener('click', (event) => event.preventDefault())
    fireEvent.click(link)
    expect(mocks.trackEvent).toHaveBeenCalledExactlyOnceWith('demo_signup_clicked', {
      demo_placement: where,
    })
  }

  it('is recorded with the place it was clicked in', () => {
    const { unmount } = show(<LiveDemo demo={demo()}>Queues</LiveDemo>)
    signUp('banner')
    unmount()

    mocks.trackEvent.mockClear()
    mocks.auth = { isAuthenticated: false, isLoading: false }
    show(<LiveDemo demo={demo()}>Queues</LiveDemo>)
    signUp('ended')
  })

  it('is told apart for somebody who has not started a demo', () => {
    mocks.auth = { isAuthenticated: false, isLoading: false }
    mocks.location = { pathname: '/', searchStr: '' }
    show(<LiveDemo demo={demo()}>Queues</LiveDemo>)
    signUp('start')
  })
})

describe('LiveDemoBanner', () => {
  it('says that somebody is there at most once a minute, and only when they are', () => {
    vi.useFakeTimers()
    show(<LiveDemoBanner demo={demo()} />)
    act(() => vi.advanceTimersByTime(5 * MINUTE))
    expect(mocks.keepLiveDemo).not.toHaveBeenCalled()
    fireEvent.pointerDown(window)
    fireEvent.keyDown(window)
    expect(mocks.keepLiveDemo).toHaveBeenCalledOnce()
    act(() => vi.advanceTimersByTime(MINUTE))
    fireEvent.keyDown(window)
    expect(mocks.keepLiveDemo).toHaveBeenCalledTimes(2)
  })

  it('asks before it starts over, because that deletes everything', async () => {
    show(<LiveDemoBanner demo={demo()} />)
    await userEvent.click(screen.getByRole('button', { name: 'Start over' }))
    expect(mocks.openLiveDemo).not.toHaveBeenCalled()
    const dialog = await screen.findByRole('dialog', { name: 'Start over?' })
    await userEvent.click(within(dialog).getByRole('button', { name: 'Start over' }))
    expect(mocks.openLiveDemo).toHaveBeenCalledOnce()
    expect(within(dialog).getByRole('button', { name: 'Start over' })).toBeDisabled()
  })

  it('says why starting over failed', async () => {
    mocks.openLiveDemo.mockRejectedValue(new Error('No connection'))
    show(<LiveDemoBanner demo={demo()} />)
    await userEvent.click(screen.getByRole('button', { name: 'Start over' }))
    const dialog = await screen.findByRole('dialog', { name: 'Start over?' })
    await userEvent.click(within(dialog).getByRole('button', { name: 'Start over' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('No connection')
  })

  it('creates a token for an agent only when asked', async () => {
    mocks.connectLiveDemoAgent.mockResolvedValue({
      url: 'https://demo.example.com/mcp',
      token: 'demo-token',
    })
    show(<LiveDemoBanner demo={demo()} />)
    expect(mocks.connectLiveDemoAgent).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: 'Connect your agent' }))
    expect(await screen.findByText('https://demo.example.com/mcp')).toBeInTheDocument()
    // PostHog leaves out everything below this class when it records a page.
    expect(
      screen.getByText('Authorization: Bearer demo-token').closest('.ph-no-capture')
    ).toBeTruthy()
  })
})
