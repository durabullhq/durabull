import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ConnectionUnavailable } from '@/components/connection-unavailable'
import { setTestEntitlement } from '@/test/entitlement'

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to }: { children: React.ReactNode; to: string }) => (
    <a href={to}>{children}</a>
  ),
}))

const reconnect = vi.hoisted(() => ({ mutate: vi.fn(), isPending: false }))
vi.mock('@/hooks/use-connections', () => ({ useReconnectConnection: () => reconnect }))

const PROPS = {
  orgSlug: 'acme',
  connectionId: 'c1',
  connectionName: 'Production',
  canManageConnection: true,
}

describe('ConnectionUnavailable', () => {
  it('explains a paused connection and sends the owner to restore it', () => {
    setTestEntitlement({ plan: 'free' })
    render(<ConnectionUnavailable {...PROPS} reason="paused" showRulesLink />)
    expect(screen.getByText('Production is paused by your plan')).toBeInTheDocument()
    expect(screen.getByText(/Nothing in your Redis was changed/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Restore or upgrade' })).toHaveAttribute(
      'href',
      '/$orgSlug/settings/billing'
    )
    expect(screen.getByRole('link', { name: 'Its alert rules' })).toBeInTheDocument()
  })

  it('tells other members who can restore it', () => {
    setTestEntitlement({ plan: 'free', canManageBilling: false })
    render(<ConnectionUnavailable {...PROPS} reason="paused" showRulesLink={false} />)
    expect(
      screen.getByText(/Ask your organization owner to restore it or upgrade/)
    ).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Restore or upgrade' })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Its alert rules' })).not.toBeInTheDocument()
  })

  it('tells members to ask an admin to enable a disabled connection', () => {
    render(
      <ConnectionUnavailable
        {...PROPS}
        canManageConnection={false}
        reason="disabled"
        showRulesLink
      />
    )
    expect(screen.getByText(/Ask an organization owner or admin to enable it/)).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Connection settings' })).not.toBeInTheDocument()
  })

  it('tells why a private connection is away, and when its connector was last there', () => {
    setTestEntitlement({ plan: 'free' })
    const lastSeenAt = new Date(Date.now() - 5 * 60_000).toISOString()
    const { rerender } = render(
      <ConnectionUnavailable
        {...PROPS}
        reason="connector"
        connector={{ state: 'offline', lastSeenAt }}
        showRulesLink={false}
      />
    )
    expect(screen.getByText('The connector of Production is offline')).toBeInTheDocument()
    expect(screen.getByText(/last seen 5m ago/)).toBeInTheDocument()
    expect(screen.getByText(/alert rules are not checked/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Connection settings' })).toBeInTheDocument()

    rerender(
      <ConnectionUnavailable
        {...PROPS}
        reason="connector"
        connector={{ state: 'waiting', lastSeenAt: null }}
        showRulesLink={false}
      />
    )
    expect(screen.getByText('Production is waiting for its connector')).toBeInTheDocument()
  })

  it('sends a disabled connection to its settings, not to billing', () => {
    setTestEntitlement({ plan: 'team' })
    render(<ConnectionUnavailable {...PROPS} reason="disabled" showRulesLink />)
    expect(screen.getByText('Production is disabled')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Connection settings' })).toHaveAttribute(
      'href',
      '/$orgSlug/settings/connections'
    )
    expect(screen.queryByRole('link', { name: 'Restore or upgrade' })).not.toBeInTheDocument()
  })

  it('says that a connection is suspended, and lets only owners and admins reconnect it', () => {
    setTestEntitlement({ plan: 'free' })
    const outage = {
      since: new Date(2026, 11, 1, 12).toISOString(),
      suspendsAt: null,
      suspendedAt: new Date(2026, 11, 9, 12).toISOString(),
    }
    const { rerender } = render(
      <ConnectionUnavailable {...PROPS} reason="unreachable" outage={outage} showRulesLink />
    )
    expect(screen.getByText('Production is suspended')).toBeInTheDocument()
    expect(screen.getByText(/could not be reached since December 1/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect Production' }))
    expect(reconnect.mutate).toHaveBeenCalledWith('c1', expect.anything())

    rerender(
      <ConnectionUnavailable
        {...PROPS}
        canManageConnection={false}
        reason="unreachable"
        outage={outage}
        showRulesLink
      />
    )
    expect(screen.getByText(/Ask an organization owner or admin to reconnect/)).toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  it('tells the day of the suspension before it happens', () => {
    setTestEntitlement({ plan: 'free' })
    render(
      <ConnectionUnavailable
        {...PROPS}
        reason="unreachable"
        outage={{
          since: new Date(2026, 11, 1, 12).toISOString(),
          suspendsAt: new Date(2026, 11, 9, 12).toISOString(),
          suspendedAt: null,
        }}
        showRulesLink={false}
      />
    )
    expect(screen.getByText('Production cannot be reached')).toBeInTheDocument()
    expect(screen.getByText(/suspends this connection on December 9/)).toBeInTheDocument()
  })
})
