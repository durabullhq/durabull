import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  canManage: true as boolean | undefined,
  failed: false,
  refetch: vi.fn(),
  connectLinearIntegrationMutateAsync: vi.fn(),
  deleteLinearIntegrationMutateAsync: vi.fn(),
  linearIntegration: null as null | {
    id: string
    connected: boolean
    validationStatus: 'valid' | 'invalid' | 'unknown'
    scopes: string
    linearOrganizationName: string | null
    defaultTeamId: string | null
    defaultProjectId: string | null
    defaultLabelIds: string[]
    defaultAssigneeId: string | null
    defaultStateId: string | null
    defaultPriority: number | null
    lastValidatedAt: string | null
  },
  saveLinearIntegrationMutateAsync: vi.fn(),
  testLinearIntegrationMutateAsync: vi.fn(),
}))

const access = vi.hoisted(() => ({ canOperate: true as boolean | undefined }))

vi.mock('@/components/connection-provider', () => ({ useConnection: () => access }))
vi.mock('@/hooks/use-app-mode', () => ({ useAppMode: () => ({ isLiveDemo: false }) }))

vi.mock('@/hooks/use-alerts', () => ({
  useLinearIntegration: () => ({
    data:
      mocks.canManage === undefined
        ? undefined
        : { integration: mocks.linearIntegration, canManage: mocks.canManage },
    isError: mocks.failed,
    refetch: mocks.refetch,
  }),
  useConnectLinearIntegration: () => ({
    mutateAsync: mocks.connectLinearIntegrationMutateAsync,
    isPending: false,
  }),
  useSaveLinearIntegration: () => ({
    mutateAsync: mocks.saveLinearIntegrationMutateAsync,
    isPending: false,
  }),
  useDeleteLinearIntegration: () => ({
    mutateAsync: mocks.deleteLinearIntegrationMutateAsync,
    isPending: false,
  }),
  useTestLinearIntegration: () => ({
    mutateAsync: mocks.testLinearIntegrationMutateAsync,
    isPending: false,
  }),
}))

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    children,
    to,
    params: _params,
    ...props
  }: {
    children?: React.ReactNode
    to?: string
  } & Record<string, unknown>) => (
    <a href={String(to ?? '#')} {...props}>
      {children}
    </a>
  ),
}))

// The Slack card has its own tests; here it only needs to render in place.
vi.mock('@/components/settings/slack-integration-card', () => ({
  SlackIntegrationCard: () => <div data-testid="slack-integration-card" />,
  useSlackOauthResultToast: () => {},
}))

vi.mock('@/hooks/use-slack', () => ({
  useSlackIntegration: () => ({ data: undefined }),
}))

import { IntegrationsSettingsPanel } from '@/components/settings/integrations-settings-panel'

describe('IntegrationsSettingsPanel', () => {
  beforeEach(() => {
    mocks.canManage = true
    mocks.failed = false
    mocks.connectLinearIntegrationMutateAsync.mockReset()
    mocks.connectLinearIntegrationMutateAsync.mockResolvedValue({
      authorizationUrl: 'https://linear.app/oauth/authorize?state=test',
    })
    mocks.deleteLinearIntegrationMutateAsync.mockReset()
    mocks.linearIntegration = null
    mocks.saveLinearIntegrationMutateAsync.mockReset()
    mocks.testLinearIntegrationMutateAsync.mockReset()
  })

  it('shows members who can connect Linear instead of a button that would be refused', () => {
    mocks.canManage = false
    render(<IntegrationsSettingsPanel orgSlug="acme" />)
    expect(screen.getByText('Ask an owner or admin to connect Linear.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /connect linear/i })).not.toBeInTheDocument()
  })

  it('shows neither the button nor the note until the role is known', () => {
    mocks.canManage = undefined
    render(<IntegrationsSettingsPanel orgSlug="acme" />)
    expect(screen.queryByRole('button', { name: /connect linear/i })).not.toBeInTheDocument()
    expect(screen.queryByTestId('admin-only-note')).not.toBeInTheDocument()
  })

  it('offers a retry when the Linear status could not be loaded', () => {
    mocks.canManage = undefined
    mocks.failed = true
    render(<IntegrationsSettingsPanel orgSlug="acme" />)
    expect(screen.getByText('The Linear status could not be loaded.')).toBeInTheDocument()
    expect(screen.queryByText('Not connected')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(mocks.refetch).toHaveBeenCalledTimes(1)
  })

  it('lets members test Linear but not change or remove it', () => {
    mocks.canManage = false
    mocks.linearIntegration = {
      id: 'linear-1',
      connected: true,
      validationStatus: 'valid',
      scopes: 'read issues:create',
      linearOrganizationName: 'Acme',
      defaultTeamId: 'INTAKE',
      defaultProjectId: null,
      defaultLabelIds: [],
      defaultAssigneeId: null,
      defaultStateId: null,
      defaultPriority: null,
      lastValidatedAt: null,
    }
    render(<IntegrationsSettingsPanel orgSlug="acme" />)
    expect(screen.getByRole('button', { name: 'Test connection' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: 'Remove' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Save defaults' })).not.toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: /default linear team/i })).toBeDisabled()
  })

  it('shows the Linear connect action before OAuth is configured', async () => {
    mocks.connectLinearIntegrationMutateAsync.mockImplementation(() => new Promise(() => {}))
    render(<IntegrationsSettingsPanel orgSlug="acme" />)

    expect(screen.getByTestId('slack-integration-card')).toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: /default linear team/i })).not.toBeInTheDocument()

    const connectButton = screen.getByRole('button', { name: /connect linear/i })
    expect(connectButton).toBeEnabled()
    fireEvent.click(connectButton)

    await waitFor(() => expect(mocks.connectLinearIntegrationMutateAsync).toHaveBeenCalledTimes(1))
  })

  it('shows and saves Linear team defaults only after Linear is connected', async () => {
    mocks.linearIntegration = {
      id: 'linear-1',
      connected: true,
      validationStatus: 'valid',
      scopes: 'read issues:create',
      linearOrganizationName: 'Acme',
      defaultTeamId: null,
      defaultProjectId: null,
      defaultLabelIds: [],
      defaultAssigneeId: null,
      defaultStateId: null,
      defaultPriority: null,
      lastValidatedAt: null,
    }
    mocks.saveLinearIntegrationMutateAsync.mockResolvedValue({
      integration: mocks.linearIntegration,
    })

    render(<IntegrationsSettingsPanel orgSlug="acme" />)

    const teamInput = screen.getByRole('textbox', { name: /default linear team/i })
    expect(teamInput).toHaveValue('')
    fireEvent.change(teamInput, { target: { value: 'team-456' } })
    fireEvent.click(screen.getByRole('button', { name: /save defaults/i }))

    await waitFor(() =>
      expect(mocks.saveLinearIntegrationMutateAsync).toHaveBeenCalledWith({
        defaultTeamId: 'team-456',
      })
    )
  })
})
