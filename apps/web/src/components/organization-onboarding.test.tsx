import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { OrganizationOnboarding } from '@/components/organization-onboarding'

const { mode, createPrivate, refresh } = vi.hoisted(() => ({
  mode: { isAuthless: true, envConnections: false, connectors: true },
  createPrivate: vi.fn(),
  refresh: vi.fn(async () => {}),
}))

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { children: React.ReactNode }) => <a href="/x">{children}</a>,
}))
vi.mock('@/components/app-top-bar', () => ({ useAppTopBar: () => {} }))
vi.mock('@/components/connection-provider', () => ({ useConnection: () => ({ canManage: true }) }))
vi.mock('@/hooks/use-app-config', () => ({
  useAppConfig: () => ({ config: { outboundAddresses: ['203.0.113.7'] } }),
}))
vi.mock('@/hooks/use-app-mode', () => ({ useAppMode: () => mode }))
vi.mock('@/hooks/use-auth', () => ({
  useAuth: () => ({ user: null }),
  listAccounts: vi.fn(),
  linkSocial: vi.fn(),
}))
vi.mock('@/hooks/use-organization', () => ({
  useActiveOrganization: () => ({ data: null }),
  useOrganizationMembers: () => ({ data: [], isLoading: false }),
  useOrganizationInvitations: () => ({ data: [], isLoading: false }),
  useInviteMember: () => ({ isPending: false, error: null }),
}))
vi.mock('@/hooks/use-connections', () => {
  const mutation = () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false, error: null })
  return {
    useCreateConnection: mutation,
    useTestConnection: mutation,
    useRunConnectionQueueDiscovery: mutation,
  }
})
vi.mock('@/hooks/use-connector', async () => {
  const { useState } = await import('react')
  return {
    useCreatePrivateConnection: () => {
      const [data, setData] = useState<unknown>()
      return {
        data,
        error: null,
        isPending: false,
        mutate: (input: unknown) => {
          createPrivate(input)
          setData({ connection: { id: 'c1' }, token: 'dbrc_secret' })
        },
      }
    },
    useRefreshConnections: () => refresh,
    useConnectorStatus: () => ({
      data: { state: 'waiting', lastSeenAt: null, version: null },
      error: null,
    }),
    useCheckConnector: () => ({ mutate: vi.fn(), reset: vi.fn(), isPending: false, error: null }),
  }
})

const PROPS = { orgSlug: 'acme', organizationName: 'Acme', onSkip: vi.fn() }

describe('OrganizationOnboarding with a private Redis', () => {
  beforeEach(() => {
    mode.connectors = true
    createPrivate.mockClear()
    refresh.mockClear()
  })

  it('needs no URL, and keeps the page open while the token is on screen', async () => {
    const onConnectorSetup = vi.fn()
    render(<OrganizationOnboarding {...PROPS} onConnectorSetup={onConnectorSetup} />)
    expect(screen.getByLabelText('Redis URL')).toBeInTheDocument()
    expect(screen.getByText(/203\.0\.113\.7/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('radio', { name: /private network/ }))
    expect(screen.queryByLabelText('Redis URL')).not.toBeInTheDocument()
    // The connector calls Durabull, so there is no firewall to open.
    expect(screen.queryByText(/203\.0\.113\.7/)).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
    expect(createPrivate).toHaveBeenCalledWith({
      name: 'Local Redis',
      environment: 'development',
      isDefault: true,
      prefix: 'bull',
    })
    expect(onConnectorSetup).toHaveBeenLastCalledWith(true)
    expect(screen.getByTestId('connector-command')).toHaveTextContent('dbrc_secret')
    expect(refresh).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Finish later' }))
    await vi.waitFor(() => expect(onConnectorSetup).toHaveBeenLastCalledWith(false))
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('does not mention it while the server has it turned off', () => {
    mode.connectors = false
    render(<OrganizationOnboarding {...PROPS} />)
    expect(screen.queryByText(/private network/)).not.toBeInTheDocument()
    expect(screen.getByLabelText('Redis URL')).toBeInTheDocument()
  })
})
