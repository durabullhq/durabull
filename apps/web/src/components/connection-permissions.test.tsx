import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Database } from 'lucide-react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ConnectionProvider } from '@/components/connection-provider'
import { ConnectionSelector } from '@/components/connection-selector'
import { NoConnectionConfigured } from '@/components/no-connection-configured'
import { OrganizationOnboarding } from '@/components/organization-onboarding'
import { ConnectionsSettingsPage } from '@/components/settings/connections-settings-page'
import { ViewOnlyBadge } from '@/components/view-only'
import { ApiError } from '@/lib/api'
import { setTestEntitlement, testEntitlement } from '@/test/entitlement'

const { listMock, updateMock, toastErrorMock, mode, auth } = vi.hoisted(() => ({
  // One object: effects depend on the user's identity.
  auth: { user: { id: 'u1' }, isAuthenticated: true },
  listMock: vi.fn(),
  updateMock: vi.fn(),
  toastErrorMock: vi.fn(),
  mode: { envConnections: false, isAuthless: false, ownRole: 'member' },
}))

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: toastErrorMock } }))
vi.mock('@tanstack/react-router', () => ({
  Link: ({
    children,
    to,
    params: _params,
    search: _search,
    ...props
  }: { children: React.ReactNode; to: string } & Record<string, unknown>) => (
    <a href={to} {...props}>
      {children}
    </a>
  ),
  Navigate: ({ to, params }: { to: string; params: { connectionId: string } }) => (
    <div data-testid="navigate">
      {to} {params.connectionId}
    </div>
  ),
  useNavigate: () => vi.fn(),
  useParams: () => ({ orgSlug: 'acme' }),
}))
vi.mock('@/components/app-top-bar', () => ({ useAppTopBar: vi.fn() }))
vi.mock('@/hooks/use-app-mode', () => ({ useAppMode: () => mode }))
vi.mock('@/hooks/use-auth', () => ({
  useAuth: () => auth,
  linkSocial: vi.fn(),
  listAccounts: vi.fn(async () => ({ data: [] })),
}))
vi.mock('@/hooks/use-organization', () => ({
  useActiveOrganization: () => ({ data: { id: 'org-1', slug: 'acme' } }),
  useOrganizationMembers: () => ({
    data: [{ userId: 'u1', role: mode.ownRole }],
    isLoading: false,
  }),
  useOrganizationInvitations: () => ({ data: [], isLoading: false }),
  useInviteMember: () => ({ mutateAsync: vi.fn(), isPending: false, error: null }),
}))
vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  api: { connections: { $get: listMock, ':id': { $patch: updateMock } } },
}))

const CONNECTIONS = ['Production', 'Staging'].map((name, index) => ({
  id: `c${index}`,
  name,
  environment: name.toLowerCase(),
  isDefault: index === 0,
  prefix: 'bull',
  enabled: true,
  suspended: false,
}))

function serve(body: unknown) {
  listMock.mockImplementation(async () => Response.json(body))
}

function show(ui: React.ReactNode) {
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <ConnectionProvider>{ui}</ConnectionProvider>
    </QueryClientProvider>
  )
}

const addButton = () => screen.queryByRole('button', { name: 'Add connection' })

describe('connection controls by role', () => {
  beforeEach(() => {
    mode.envConnections = false
    mode.isAuthless = false
    mode.ownRole = 'member'
    updateMock.mockReset()
    toastErrorMock.mockReset()
  })

  it('gives owners and admins every control', async () => {
    serve({ connections: CONNECTIONS, canManage: true })
    show(<ConnectionsSettingsPage />)
    expect(await screen.findAllByRole('button', { name: 'Edit' })).toHaveLength(2)
    expect(addButton()).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: /Show connection URL/ })).toHaveLength(2)
    expect(screen.queryByTestId('admin-only-note')).not.toBeInTheDocument()
  })

  it('shows members the list with a reason instead of controls', async () => {
    serve({ connections: CONNECTIONS, canManage: false })
    show(<ConnectionsSettingsPage createFromSearch />)
    expect(
      await screen.findByText('Only owners and admins can change connections.')
    ).toBeInTheDocument()
    expect(screen.getAllByTestId(/^connection-card-/)).toHaveLength(2)
    expect(addButton()).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /More actions/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Show connection URL/ })).not.toBeInTheDocument()
    // The ?create=1 link must not open a form that cannot be saved.
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('reserves the space of the add button while the role loads, without showing it', () => {
    listMock.mockImplementation(() => new Promise(() => {}))
    show(<ConnectionsSettingsPage />)
    expect(addButton()).not.toBeInTheDocument()
    expect(screen.getByTestId('add-connection-button').closest('[inert]')).toHaveClass('invisible')
    expect(screen.queryByTestId('admin-only-note')).not.toBeInTheDocument()
  })

  it('keeps the controls when an older server does not send the field', async () => {
    serve({ connections: CONNECTIONS })
    show(<ConnectionsSettingsPage />)
    expect(await screen.findAllByRole('button', { name: 'Edit' })).toHaveLength(2)
  })

  it('explains a menu action that was refused', async () => {
    serve({ connections: CONNECTIONS, canManage: true })
    updateMock.mockRejectedValue(new ApiError('Only owners and admins can do this.', 403, {}))
    show(<ConnectionsSettingsPage />)
    await userEvent.click(
      await screen.findByRole('button', { name: 'More actions for Production' })
    )
    await userEvent.click(screen.getByRole('menuitem', { name: 'Disable' }))
    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith('Could not update Production', {
        description: 'Only owners and admins can do this.',
      })
    )
  })

  it.each([
    [true, 'Manage connections'],
    [false, 'View connections'],
  ])('labels the switcher link for canManage %s', async (canManage, label) => {
    serve({ connections: CONNECTIONS, canManage })
    show(<ConnectionSelector />)
    await userEvent.click(await screen.findByRole('button', { name: 'Switch connection' }))
    expect(screen.getByRole('menuitem', { name: label })).toBeInTheDocument()
  })

  describe('pages opened directly without a connection', () => {
    const page = (
      <NoConnectionConfigured
        orgSlug="acme"
        area="Workers"
        icon={Database}
        connectionPage="workers"
      />
    )
    const askAdmin = () => screen.queryByText(/Ask an organization owner or admin/)

    it('says nothing about roles while the connections load', () => {
      listMock.mockImplementation(() => new Promise(() => {}))
      show(page)
      expect(screen.getByText('Loading connections…')).toBeInTheDocument()
      expect(askAdmin()).not.toBeInTheDocument()
      expect(screen.queryByText('No Redis connection')).not.toBeInTheDocument()
    })

    it('shows a failed request as a failure, and recovers on retry', async () => {
      listMock.mockImplementation(async () => Response.json({ error: 'Boom' }, { status: 500 }))
      show(page)
      expect(await screen.findByText('Connections failed to load')).toBeInTheDocument()
      expect(screen.getByText('Boom')).toBeInTheDocument()
      expect(askAdmin()).not.toBeInTheDocument()

      serve({ connections: [], canManage: true })
      await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
      expect(await screen.findByRole('link', { name: /Connect a Redis/ })).toBeInTheDocument()
    })

    it('offers owners the way to connect one', async () => {
      serve({ connections: [], canManage: true })
      show(page)
      expect(await screen.findByRole('link', { name: /Connect a Redis/ })).toBeInTheDocument()
      expect(askAdmin()).not.toBeInTheDocument()
    })

    it('tells members whom to ask', async () => {
      serve({ connections: [], canManage: false })
      show(page)
      expect(await screen.findByText(/Ask an organization owner or admin/)).toBeInTheDocument()
      expect(screen.queryByRole('link', { name: /Connect a Redis/ })).not.toBeInTheDocument()
    })

    it('opens the page of the connection when there is one', async () => {
      serve({ connections: CONNECTIONS, canManage: false })
      show(page)
      expect(await screen.findByTestId('navigate')).toHaveTextContent(
        '/$orgSlug/c/$connectionId/workers c0'
      )
    })
  })

  describe('the view-only badge', () => {
    const badge = () => screen.queryByRole('button', { name: 'View only' })
    // Something that appears once the role is known.
    const ui = (
      <>
        <ViewOnlyBadge />
        <ConnectionSelector />
      </>
    )

    it('tells viewers why there are no controls, also by keyboard', async () => {
      serve({ connections: CONNECTIONS, canManage: false, canOperate: false })
      show(ui)
      await waitFor(() => expect(badge()).toBeInTheDocument())
      await userEvent.tab()
      expect(badge()).toHaveFocus()
      expect((await screen.findAllByText(/Your role is Viewer/)).length).toBeGreaterThan(0)
    })

    it.each([
      ['members', { canManage: false, canOperate: true }],
      ['an older server without the field', { canManage: false }],
    ])('stays away for %s', async (_, access) => {
      serve({ connections: CONNECTIONS, ...access })
      show(ui)
      await screen.findByRole('button', { name: 'Switch connection' })
      expect(badge()).not.toBeInTheDocument()
    })

    it('stays away while the role loads', () => {
      listMock.mockImplementation(() => new Promise(() => {}))
      show(ui)
      expect(badge()).not.toBeInTheDocument()
    })
  })

  it('replaces the onboarding form with the next step for members', async () => {
    serve({ connections: [], canManage: false })
    show(<OrganizationOnboarding orgSlug="acme" organizationName="Acme" onSkip={vi.fn()} />)
    expect(await screen.findByTestId('onboarding-ask-admin')).toBeInTheDocument()
    expect(screen.queryByLabelText('Redis URL')).not.toBeInTheDocument()
  })

  it('shows the onboarding form to admins and to the local user', async () => {
    mode.isAuthless = true
    serve({ connections: [], canManage: true })
    show(<OrganizationOnboarding orgSlug="acme" organizationName="Acme" onSkip={vi.fn()} />)
    expect(await screen.findByLabelText('Redis URL')).toBeInTheDocument()
    expect(screen.queryByTestId('onboarding-ask-admin')).not.toBeInTheDocument()
  })

  it('offers the viewer role in onboarding only once the plan is known to have it', async () => {
    mode.ownRole = 'owner'
    serve({ connections: [], canManage: true })
    const ui = <OrganizationOnboarding orgSlug="acme" organizationName="Acme" onSkip={vi.fn()} />
    const viewerOffered = async () => {
      show(ui)
      await screen.findByRole('option', { name: 'Admin' })
      const offered = screen.queryByRole('option', { name: 'Viewer' }) !== null
      cleanup()
      return offered
    }
    testEntitlement.current = { ...testEntitlement.current, isKnown: false }
    expect(await viewerOffered()).toBe(false)
    setTestEntitlement({ plan: 'team' })
    expect(await viewerOffered()).toBe(false)
    setTestEntitlement({ plan: 'business' })
    expect(await viewerOffered()).toBe(true)
  })

  it('keeps the environment-variable guide for every role', async () => {
    mode.envConnections = true
    serve({ connections: [], canManage: false })
    show(<OrganizationOnboarding orgSlug="acme" organizationName="Acme" onSkip={vi.fn()} />)
    expect(
      await screen.findByText(/reads its Redis connections from environment/)
    ).toBeInTheDocument()
    expect(screen.queryByTestId('onboarding-ask-admin')).not.toBeInTheDocument()
  })
})
