import { fireEvent, render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { ConnectionsSettingsPage } from '@/components/settings/connections-settings-page'

const plan = vi.hoisted(() => ({ atLimit: false }))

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
  CopyButton: () => null,
  useSettingsTopBar: () => {},
}))
vi.mock('@/components/connection-provider', () => ({
  useConnection: () => ({ connections: [], isLoading: false, error: null }),
}))
vi.mock('@/hooks/use-app-mode', () => ({
  useAppMode: () => ({ isAuthless: true, envConnections: false, connectors: true }),
}))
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
    useRunConnectionQueueDiscovery: mutation,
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
