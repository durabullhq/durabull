import { fireEvent, render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { ConnectionsSettingsPage } from '@/components/settings/connections-settings-page'

const { plan, mode, access } = vi.hoisted(() => ({
  plan: { atLimit: false },
  mode: { isAuthless: true, envConnections: false, connectors: true },
  access: { connections: [] as object[], canManage: true, error: null },
}))

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { children: React.ReactNode }) => <a href="/x">{children}</a>,
  useNavigate: () => vi.fn(),
  useParams: () => ({ orgSlug: 'acme' }),
}))
vi.mock('@/components/settings/settings-layout', () => ({
  SettingsPage: ({ children, actions }: Record<string, React.ReactNode>) => (
    <div>
      {actions}
      {children}
    </div>
  ),
  AdminActions: ({ children, canManage }: Record<string, React.ReactNode>) =>
    canManage ? children : null,
  CopyButton: () => null,
  useSettingsTopBar: () => {},
}))
vi.mock('@/components/connection-provider', () => ({
  useConnection: () => access,
}))
vi.mock('@/hooks/use-app-config', () => ({
  useAppConfig: () => ({ config: { outboundAddresses: ['203.0.113.7'] } }),
}))
vi.mock('@/hooks/use-app-mode', () => ({ useAppMode: () => mode }))
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ user: null }) }))
vi.mock('@/hooks/use-organization', () => ({ useOrganizationMembers: () => ({ data: [] }) }))
vi.mock('@/hooks/use-entitlement', () => ({
  useEntitlement: () => ({ isLoading: false, capacity: () => ({ atLimit: plan.atLimit }) }),
}))
vi.mock('@/hooks/use-connections', () => {
  const mutation = () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false, error: null })
  const query = () => ({ data: undefined, isLoading: false, isPending: false, error: null })
  return {
    useConnectionDetail: query,
    useConnectionQueueDiscoveryStatus: query,
    useCreateConnection: mutation,
    useDeleteConnection: mutation,
    useReconnectConnection: mutation,
    useRunConnectionQueueDiscovery: mutation,
    useSetDefaultConnection: mutation,
    useTestConnection: mutation,
    useUpdateConnection: mutation,
  }
})
vi.mock('@/hooks/use-connector', () => ({
  useCreatePrivateConnection: () => ({
    mutateAsync: async () => ({ connection: { id: 'c1' }, token: 'dbrc_secret' }),
    isPending: false,
    error: null,
  }),
  useRefreshConnections: () => async () => {},
  useConnectorStatus: () => ({
    data: { state: 'waiting', lastSeenAt: null, version: null },
    error: null,
  }),
  useRotateConnectorToken: () => ({ mutate: vi.fn(), isPending: false, error: null }),
  useRevokeConnectorToken: () => ({ mutate: vi.fn(), isPending: false, error: null }),
  useCheckConnector: () => ({ mutate: vi.fn(), reset: vi.fn(), isPending: false, error: null }),
}))

it('does not show the token of the last connection when the form opens again', async () => {
  render(<ConnectionsSettingsPage />)
  const open = () =>
    fireEvent.click(screen.getAllByRole('button', { name: /Add connection|Connect Redis/ })[0]!)
  open()
  fireEvent.click(screen.getByRole('radio', { name: /private network/ }))
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Private' } })
  fireEvent.submit(screen.getByLabelText('Name').closest('form')!)
  expect(await screen.findByTestId('connector-command')).toHaveTextContent('dbrc_secret')

  fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
  await vi.waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  open()
  expect(screen.queryByTestId('connector-command')).not.toBeInTheDocument()
  expect(screen.getByRole('radio', { name: /can reach it/ })).toBeChecked()
  expect(screen.getByLabelText('Name')).toHaveValue('')
})

it('keeps showing the token when the new connection used the last slot', async () => {
  const { rerender } = render(<ConnectionsSettingsPage createFromSearch />)
  fireEvent.click(screen.getByRole('radio', { name: /private network/ }))
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Private' } })
  fireEvent.submit(screen.getByLabelText('Name').closest('form')!)
  expect(await screen.findByTestId('connector-command')).toBeInTheDocument()
  plan.atLimit = true
  rerender(<ConnectionsSettingsPage createFromSearch />)
  expect(screen.getByTestId('connector-command')).toHaveTextContent('dbrc_secret')
  plan.atLimit = false
})

it('shows no addresses for a firewall when Redis is private', () => {
  render(<ConnectionsSettingsPage createFromSearch />)
  expect(screen.getByText(/203\.0\.113\.7/)).toBeInTheDocument()
  fireEvent.click(screen.getByRole('radio', { name: /private network/ }))
  expect(screen.queryByText(/203\.0\.113\.7/)).not.toBeInTheDocument()
})

it('is the form it was before while the server has connectors turned off', () => {
  mode.connectors = false
  render(<ConnectionsSettingsPage createFromSearch />)
  expect(screen.getByRole('heading', { name: 'Add connection' })).toBeInTheDocument()
  expect(screen.queryByRole('radio')).not.toBeInTheDocument()
  expect(screen.getByLabelText('Connection URL')).toBeInTheDocument()
  mode.connectors = true
})

it('shows everybody the state of a connector, and its token to owners and admins only', () => {
  access.connections = [
    { id: 'c1', name: 'Private', kind: 'connector', environment: 'staging', prefix: 'bull' },
  ]
  for (const canManage of [false, true]) {
    access.canManage = canManage
    const { unmount } = render(<ConnectionsSettingsPage />)
    expect(screen.queryAllByRole('button', { name: 'Add connection' })).toHaveLength(
      canManage ? 1 : 0
    )
    fireEvent.click(screen.getByRole('button', { name: 'Connector' }))
    expect(screen.getByRole('dialog', { name: 'Connector of Private' })).toBeInTheDocument()
    for (const name of ['Replace token', 'Revoke token'])
      expect(screen.queryAllByRole('button', { name })).toHaveLength(canManage ? 1 : 0)
    unmount()
  }
  access.connections = []
})

it('marks connections whose Redis is gone, and lets owners and admins reconnect them', () => {
  const since = new Date(2026, 11, 1, 12).toISOString()
  const row = { environment: 'production', prefix: 'bull', enabled: true, suspended: false }
  access.connections = [
    {
      ...row,
      id: 'c1',
      name: 'Gone',
      unreachable: {
        since,
        suspendsAt: null,
        suspendedAt: new Date(2026, 11, 9, 12).toISOString(),
      },
    },
    {
      ...row,
      id: 'c2',
      name: 'Going',
      unreachable: {
        since,
        suspendsAt: new Date(2026, 11, 9, 12).toISOString(),
        suspendedAt: null,
      },
    },
    { ...row, id: 'c3', name: 'Fine', unreachable: null },
  ]
  render(<ConnectionsSettingsPage />)
  expect(
    screen.getAllByTestId('connection-outage-badge').map((badge) => badge.textContent)
  ).toEqual(expect.arrayContaining(['Suspended', 'Unreachable']))
  expect(screen.getByText(/alerts are off until you reconnect/)).toBeInTheDocument()
  expect(screen.getByText(/Suspended on December 9 unless it answers/)).toBeInTheDocument()
  expect(screen.getAllByRole('button', { name: /^Reconnect/ })).toHaveLength(2)
  access.connections = []
})
