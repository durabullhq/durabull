import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TeamSettingsPage } from '@/components/settings/team-settings-page'

const mocks = vi.hoisted(() => ({
  ownRole: 'owner',
  requiredPlan: null as string | null,
  updateRole: vi.fn(),
  invite: vi.fn(),
  requestUpgrade: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: mocks.toastError } }))
vi.mock('@/components/settings/settings-layout', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/settings/settings-layout')>()),
  useSettingsTopBar: vi.fn(),
}))
vi.mock('@/hooks/use-app-mode', () => ({ useAppMode: () => ({ isAuthless: false }) }))
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ user: { id: 'u-self' } }) }))
vi.mock('@/lib/billing', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/billing')>()),
  requestUpgrade: mocks.requestUpgrade,
}))
vi.mock('@/components/billing/plan-access', () => ({
  CapacityCount: () => null,
  FeaturePlanBadge: () => null,
  FeatureUpgradeNote: () => <p>Viewer needs Business</p>,
  PausedBadge: () => null,
}))
vi.mock('@/hooks/use-entitlement', () => ({
  useEntitlement: () => ({
    capacity: () => ({ atLimit: false }),
    isPaused: () => false,
    can: () => mocks.requiredPlan === null,
    feature: () => ({ allowed: mocks.requiredPlan === null, requiredPlan: mocks.requiredPlan }),
  }),
}))
vi.mock('@/hooks/use-organization', () => {
  const person = (id: string, role: string) => ({
    id: `m-${id}`,
    userId: `u-${id}`,
    role,
    createdAt: '2026-01-01',
    user: { id: `u-${id}`, name: id, email: `${id}@example.com`, image: null },
  })
  const idle = { mutateAsync: vi.fn(), isPending: false, error: null, reset: vi.fn() }
  return {
    MEMBER_ROLES: { OWNER: 'owner', ADMIN: 'admin', MEMBER: 'member', VIEWER: 'viewer' },
    useActiveOrganization: () => ({ data: { id: 'org-1', name: 'Acme' }, isLoading: false }),
    useOrganizationMembers: () => ({
      data: [
        person('self', mocks.ownRole),
        person('sam', 'member'),
        person('vic', 'viewer'),
        person('odd', 'support'),
      ],
      isLoading: false,
    }),
    useOrganizationInvitations: () => ({ data: [], isLoading: false }),
    useUpdateMemberRole: () => ({ ...idle, mutateAsync: mocks.updateRole }),
    useInviteMember: () => ({ ...idle, mutateAsync: mocks.invite }),
    useCancelInvitation: () => idle,
    useRemoveMember: () => idle,
    useResendInvitation: () => idle,
  }
})

const roleOf = (name: string) => screen.getByRole('combobox', { name: `Role for ${name}` })

describe('TeamSettingsPage roles', () => {
  beforeEach(() => {
    mocks.ownRole = 'owner'
    mocks.requiredPlan = null
    for (const mock of [mocks.updateRole, mocks.invite]) mock.mockReset().mockResolvedValue({})
    mocks.requestUpgrade.mockReset()
    mocks.toastError.mockReset()
  })

  it('assigns the viewer role and explains every role', async () => {
    render(<TeamSettingsPage />)
    expect(roleOf('vic')).toHaveValue('viewer')
    expect(within(roleOf('sam')).queryByRole('option', { name: 'Owner' })).toBeNull()
    fireEvent.change(roleOf('sam'), { target: { value: 'viewer' } })
    await waitFor(() =>
      expect(mocks.updateRole).toHaveBeenCalledWith({
        memberId: 'm-sam',
        role: 'viewer',
        oldRole: 'member',
      })
    )
    expect(screen.getByText('What each role can do')).toBeInTheDocument()
    expect(screen.getByText(/but not change anything/)).toBeInTheDocument()
  })

  it('asks for an upgrade instead of sending a change the plan refuses', () => {
    mocks.requiredPlan = 'business'
    render(<TeamSettingsPage />)
    expect(
      within(roleOf('sam')).getByRole('option', { name: 'Viewer (Business)' })
    ).toBeInTheDocument()
    fireEvent.change(roleOf('sam'), { target: { value: 'viewer' } })
    expect(mocks.requestUpgrade).toHaveBeenCalledWith('members.viewer_role')
    expect(mocks.updateRole).not.toHaveBeenCalled()
    expect(roleOf('sam')).toHaveValue('member')
  })

  it('still lets a viewer become a member on a plan without the role', async () => {
    mocks.requiredPlan = 'business'
    render(<TeamSettingsPage />)
    expect(within(roleOf('vic')).getByRole('option', { name: 'Viewer' })).toBeInTheDocument()
    fireEvent.change(roleOf('vic'), { target: { value: 'member' } })
    await waitFor(() => expect(mocks.updateRole).toHaveBeenCalledTimes(1))
  })

  it('shows a role it does not know as what it can do', () => {
    render(<TeamSettingsPage />)
    expect(roleOf('odd')).toHaveValue('viewer')
  })

  it('says why a role change failed', async () => {
    mocks.updateRole.mockRejectedValue(new Error('The last owner must stay'))
    render(<TeamSettingsPage />)
    fireEvent.change(roleOf('sam'), { target: { value: 'admin' } })
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith('Could not change the role', {
        description: 'The last owner must stay',
      })
    )
  })

  it.each(['member', 'viewer'])('shows a %s the roles without controls', (role) => {
    mocks.ownRole = role
    render(<TeamSettingsPage />)
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /invite/i })).not.toBeInTheDocument()
    expect(screen.getAllByText('Viewer').length).toBeGreaterThan(1)
  })

  it('invites a viewer, or explains the plan it needs', async () => {
    const { unmount } = render(<TeamSettingsPage />)
    await userEvent.click(screen.getByRole('button', { name: 'Invite member' }))
    await userEvent.type(screen.getByLabelText('Email address'), 'new@example.com')
    await userEvent.selectOptions(screen.getByLabelText('Role'), 'viewer')
    await userEvent.click(screen.getByRole('button', { name: 'Send invitation' }))
    expect(mocks.invite).toHaveBeenCalledWith({
      email: 'new@example.com',
      role: 'viewer',
      organizationId: 'org-1',
    })
    unmount()

    mocks.requiredPlan = 'business'
    render(<TeamSettingsPage />)
    await userEvent.click(screen.getByRole('button', { name: 'Invite member' }))
    await userEvent.type(screen.getByLabelText('Email address'), 'new@example.com')
    await userEvent.selectOptions(screen.getByLabelText('Role'), 'viewer')
    expect(screen.getByText('Viewer needs Business')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Send invitation' })).toBeDisabled()
  })
})
