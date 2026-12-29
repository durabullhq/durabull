import { fireEvent, render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { Route } from './$orgSlug.c.$connectionId'

const location = vi.hoisted(() => ({ pathname: '' }))
const direct = vi.hoisted(() => ({ connection: null as object | null }))

vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (options: object) => ({
    options,
    useParams: () => ({ orgSlug: 'acme', connectionId: 'c1' }),
  }),
  Outlet: () => (
    <>
      <p>page</p>
      <input aria-label="draft" />
    </>
  ),
  useLocation: () => location.pathname,
}))
vi.mock('@/components/connection-provider', () => ({
  useConnection: () => ({
    connections: [
      direct.connection ?? { id: 'c1', name: 'Private', kind: 'connector', enabled: true },
    ],
  }),
}))
vi.mock('@/components/connection-unavailable', () => ({
  ConnectionUnavailable: () => <p>away</p>,
}))
vi.mock('@/hooks/use-app-mode', () => ({ useAppMode: () => ({ connectors: true }) }))
vi.mock('@/hooks/use-connector', () => ({
  useConnectorStatus: () => ({ data: { state: 'offline', lastSeenAt: null } }),
}))

it.each([
  ['/acme/c/c1/alerts', true],
  ['/acme/c/c1/alerts/rules', true],
  ['/acme/c/c1/queues/alerts', false],
  ['/acme/c/c1/queues', false],
])('without its connector %s is shown: %s', (pathname, shown) => {
  location.pathname = pathname
  const Layout = (Route.options as { component: React.ComponentType }).component
  render(<Layout />)
  expect(screen.getByText('away')).toBeInTheDocument()
  expect(screen.queryByText('page') !== null).toBe(shown)
})

it('keeps the page as it is when a warning about an outage comes and goes', () => {
  location.pathname = '/acme/c/c1/alerts/new'
  const healthy = { id: 'c1', name: 'Direct', enabled: true }
  const outage = { since: '2026-12-01', suspendsAt: '2026-12-09', suspendedAt: null }
  const Layout = (Route.options as { component: React.ComponentType }).component
  direct.connection = healthy
  const { rerender } = render(<Layout />)
  fireEvent.change(screen.getByLabelText('draft'), { target: { value: 'unsaved' } })

  direct.connection = { ...healthy, unreachable: outage }
  rerender(<Layout />)
  expect(screen.getByText('away')).toBeInTheDocument()
  expect(screen.getByLabelText('draft')).toHaveValue('unsaved')

  direct.connection = healthy
  rerender(<Layout />)
  expect(screen.queryByText('away')).toBeNull()
  expect(screen.getByLabelText('draft')).toHaveValue('unsaved')
  direct.connection = null
})
