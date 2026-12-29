import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DemoLink } from './demo-link'

const mode = vi.hoisted(() => ({ current: { isAuthless: false, envConnections: false } }))
const trackEvent = vi.hoisted(() => vi.fn())
vi.mock('@/hooks/use-app-mode', () => ({ useAppMode: () => mode.current }))
vi.mock('@durabull/analytics/browser', () => ({ trackEvent }))

beforeEach(() => {
  mode.current = { isAuthless: false, envConnections: false }
})

describe('DemoLink', () => {
  it('opens the demo for this organization', () => {
    render(<DemoLink orgSlug="acme" placement="onboarding" />)
    const link = screen.getByRole('link', { name: 'Look around with demo data' })
    expect(link).toHaveAttribute('href', '/~demo?org=acme')
    link.addEventListener('click', (event) => event.preventDefault())
    link.click()
    expect(trackEvent).toHaveBeenCalledWith('demo_opened', {
      demo_placement: 'onboarding',
      demo_kind: 'browser',
    })
  })

  it.each([
    { isAuthless: true, envConnections: false },
    { isAuthless: false, envConnections: true },
  ])('is not offered where a Redis is already at hand: %o', (current) => {
    mode.current = current
    render(<DemoLink orgSlug="acme" placement="no_connection" />)
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
  })
})
