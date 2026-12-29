import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { AdminActions, SettingsLayout } from '@/components/settings/settings-layout'

const appModeState = vi.hoisted(() => ({
  isAuthless: false,
  billingEnabled: false,
  weeklyEmailEnabled: false,
  isLiveDemo: false,
}))

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    children,
    to,
    ...props
  }: {
    children: React.ReactNode
    to: string
  } & React.AnchorHTMLAttributes<HTMLAnchorElement>) => (
    <a href={to} {...props}>
      {children}
    </a>
  ),
  useLocation: () => ({
    pathname: '/acme/settings/connections',
  }),
}))

vi.mock('@/hooks/use-app-mode', () => ({
  useAppMode: () => appModeState,
}))

describe('SettingsLayout', () => {
  it('renders all settings nav items when auth is enabled', () => {
    appModeState.isAuthless = false
    render(
      <SettingsLayout orgSlug="acme">
        <div>Content</div>
      </SettingsLayout>
    )

    expect(screen.getByRole('link', { name: /authentication/i })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Activity' })).toHaveAttribute(
      'href',
      '/acme/settings/activity'
    )
    expect(screen.getByRole('link', { name: /appearance/i })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /integrations/i })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /alert destinations/i })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /alert destinations/i })).toHaveAttribute(
      'href',
      '/acme/settings/destinations'
    )
    expect(screen.getByRole('link', { name: /connections/i })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /team/i })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /about/i })).toBeInTheDocument()
  })

  it('leaves out signing in, and explains missing actions, in the live demo', () => {
    appModeState.isAuthless = false
    appModeState.isLiveDemo = true
    try {
      render(
        <SettingsLayout orgSlug="acme">
          <AdminActions canManage={false} note="Only owners can do this.">
            <button type="button">Add</button>
          </AdminActions>
        </SettingsLayout>
      )
      expect(screen.queryByRole('link', { name: 'Authentication' })).not.toBeInTheDocument()
      expect(screen.queryByRole('link', { name: 'Service accounts' })).not.toBeInTheDocument()
      expect(screen.getByRole('link', { name: 'Team' })).toBeInTheDocument()
      expect(screen.getByTestId('admin-only-note')).toHaveTextContent('Read-only in the demo.')
    } finally {
      appModeState.isLiveDemo = false
    }
  })

  it('links notifications only where the weekly summary is sent', () => {
    appModeState.isAuthless = false
    const layout = (
      <SettingsLayout orgSlug="acme">
        <div>Content</div>
      </SettingsLayout>
    )
    const { unmount } = render(layout)
    expect(screen.queryByRole('link', { name: 'Notifications' })).not.toBeInTheDocument()
    unmount()

    appModeState.weeklyEmailEnabled = true
    render(layout)
    appModeState.weeklyEmailEnabled = false
    expect(screen.getByRole('link', { name: 'Notifications' })).toHaveAttribute(
      'href',
      '/acme/settings/notifications'
    )
  })

  it('groups the sections and marks the current one', () => {
    appModeState.isAuthless = false
    render(
      <SettingsLayout orgSlug="acme">
        <div>Content</div>
      </SettingsLayout>
    )

    expect(screen.getByRole('navigation', { name: 'Settings' })).toBeInTheDocument()
    expect(screen.getAllByRole('group')).toHaveLength(4)
    for (const label of ['Workspace', 'Alerting', 'Security', 'Preferences']) {
      expect(screen.getByRole('group', { name: label })).toBeInTheDocument()
    }
    expect(screen.getByRole('link', { name: 'Connections' })).toHaveAttribute(
      'aria-current',
      'page'
    )
    expect(screen.getByRole('link', { name: 'About' })).not.toHaveAttribute('aria-current')
  })

  it('hides everything about people and sign-in on an install without accounts', () => {
    appModeState.isAuthless = true
    render(
      <SettingsLayout orgSlug="acme">
        <div>Content</div>
      </SettingsLayout>
    )

    expect(screen.queryByRole('link', { name: /team/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /service accounts/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /activity/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /authentication/i })).not.toBeInTheDocument()
    // A group with no visible sections is dropped instead of leaving an empty label.
    expect(screen.queryByRole('group', { name: 'Security' })).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Connections' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Appearance' })).toBeInTheDocument()
  })

  it('shows billing only when Cloud billing is enabled', () => {
    appModeState.isAuthless = false
    appModeState.billingEnabled = false
    const { unmount } = render(
      <SettingsLayout orgSlug="acme">
        <div>Content</div>
      </SettingsLayout>
    )
    expect(screen.queryByRole('link', { name: /billing/i })).not.toBeInTheDocument()
    unmount()

    appModeState.billingEnabled = true
    render(
      <SettingsLayout orgSlug="acme">
        <div>Content</div>
      </SettingsLayout>
    )
    expect(screen.getByRole('link', { name: /billing/i })).toHaveAttribute(
      'href',
      '/acme/settings/billing'
    )
  })
})
