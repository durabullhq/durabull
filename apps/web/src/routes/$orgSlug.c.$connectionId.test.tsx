import { render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { Route } from './$orgSlug.c.$connectionId'

const location = vi.hoisted(() => ({ pathname: '' }))

vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (options: object) => ({
    options,
    useParams: () => ({ orgSlug: 'acme', connectionId: 'c1' }),
  }),
  Outlet: () => <p>page</p>,
  useLocation: () => location.pathname,
}))
vi.mock('@/components/connection-provider', () => ({
  useConnection: () => ({
    connections: [{ id: 'c1', name: 'Private', kind: 'connector', enabled: true }],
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
