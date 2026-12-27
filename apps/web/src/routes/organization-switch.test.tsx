import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  events: [] as string[],
  auth: {
    isAuthenticated: true,
    isLoading: false,
    user: { id: 'u1', email: 'ada@example.com' } as { id: string; email: string } | undefined,
    refetch: async () => {},
    signIn: { email: async () => ({}), social: async () => ({}) },
    signUp: { email: async () => ({}) },
    signOut: async () => {},
  },
  accept: async () => ({}),
}))

vi.mock('@durabull/auth/client', () => ({
  isSafeAppRedirectPath: () => true,
  organization: {
    list: async () => ({ data: [{ id: 'org-new', slug: 'new', name: 'New' }] }),
    setActive: async () => {
      mocks.events.push('switched')
      return { data: {} }
    },
  },
}))
vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (options: object) => ({ options, useSearch: () => ({}) }),
  redirect: (target: object) => target,
  Link: ({ children }: { children: React.ReactNode }) => <a href="/">{children}</a>,
  useNavigate: () => () => mocks.events.push('navigated'),
  useParams: () => ({ invitationId: 'invite-1' }),
}))
vi.mock('@/hooks/use-auth', () => ({
  useAuth: () => mocks.auth,
  getAuthErrorMessage: () => 'failed',
}))
vi.mock('@/hooks/use-organization', async (importOriginal) => {
  const idle = () => ({ mutateAsync: vi.fn(), isPending: false })
  return {
    ...(await importOriginal<typeof import('@/hooks/use-organization')>()),
    useAcceptInvitation: () => ({ mutateAsync: mocks.accept, isPending: false }),
    useRejectInvitation: idle,
    useCreateOrganization: idle,
    useSetActiveOrganization: idle,
    useCheckSlug: idle,
    useOrganizations: () => ({ data: [], isLoading: false }),
    usePendingInvitations: () => ({
      data: [
        {
          id: 'invite-1',
          organizationId: 'org-new',
          organizationName: 'New',
          role: 'member',
          expiresAt: new Date(Date.now() + 86_400_000),
        },
      ],
      isLoading: false,
    }),
    useInvitationById: () => ({
      data: {
        invitation: { id: 'invite-1', email: 'ada@example.com', role: 'member', expiresAt: null },
        organization: { id: 'org-new', slug: 'new', name: 'New', logo: null },
        inviter: { name: 'Grace', email: 'grace@example.com', image: null },
      },
      isLoading: false,
      error: null,
    }),
  }
})

import { Route as InviteRoute } from './invite.$invitationId'
import { Route as SetupRoute } from './setup-organization'

type TestRoute = { options: { component: React.ComponentType } }

/** The previous organization's list, in which the user was an admin. */
function open(route: unknown) {
  const queryClient = new QueryClient()
  queryClient.setQueryData(['connections'], { connections: [{ id: 'old' }], canManage: true })
  const Page = (route as TestRoute).options.component
  render(
    <QueryClientProvider client={queryClient}>
      <Page />
    </QueryClientProvider>
  )
  return () => queryClient.getQueryData(['connections'])
}

describe('joining another organization', () => {
  beforeEach(() => {
    mocks.events.length = 0
    mocks.auth.isAuthenticated = true
    mocks.auth.user = { id: 'u1', email: 'ada@example.com' }
    sessionStorage.clear()
  })

  async function expectSwitched(cached: () => unknown) {
    await waitFor(() => expect(mocks.events).toEqual(['switched', 'navigated']))
    expect(cached()).toBeUndefined()
  }

  it('drops the previous connections when a signed-in user accepts', async () => {
    const cached = open(InviteRoute)
    await userEvent.click(screen.getByRole('button', { name: /accept/i }))
    await expectSwitched(cached)
  })

  it('drops them when signing in to accept', async () => {
    mocks.auth.isAuthenticated = false
    mocks.auth.user = undefined
    const cached = open(InviteRoute)
    await userEvent.type(screen.getByLabelText('Password'), 'long-enough')
    await userEvent.click(screen.getByRole('button', { name: /sign in & accept/i }))
    await expectSwitched(cached)
  })

  it('drops them when signing up to accept', async () => {
    mocks.auth.isAuthenticated = false
    mocks.auth.user = undefined
    const cached = open(InviteRoute)
    await userEvent.click(screen.getByRole('button', { name: 'Sign up' }))
    await userEvent.type(screen.getByLabelText('Name'), 'Ada')
    await userEvent.type(screen.getByLabelText('Password'), 'long-enough')
    await userEvent.type(screen.getByLabelText('Confirm password'), 'long-enough')
    await userEvent.click(screen.getByRole('button', { name: /create account & accept/i }))
    await expectSwitched(cached)
  })

  it('drops them when accepting from the setup page', async () => {
    const cached = open(SetupRoute)
    await userEvent.click(screen.getByRole('button', { name: /accept|join/i }))
    await expectSwitched(cached)
  })
})
