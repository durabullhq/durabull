import { act, fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { UpgradePromptHost } from '@/components/billing/upgrade-prompt-host'
import { BILLING_DENIED_EVENT } from '@/lib/api'

const { billingState, reportMock, startTrial } = vi.hoisted(() => ({
  billingState: { canManageBilling: true, trialOfferDays: null as number | null },
  reportMock: vi.fn(),
  startTrial: vi.fn(),
}))

vi.mock('@/hooks/use-billing', () => ({
  reportUpgradePromptShown: reportMock,
  useStartTrial: () => ({ mutate: startTrial, isPending: false }),
}))
vi.mock('@/hooks/use-entitlement', () => ({
  useEntitlement: () => billingState,
}))

function deny(detail: Record<string, unknown>) {
  act(() => {
    window.dispatchEvent(new CustomEvent(BILLING_DENIED_EVENT, { detail }))
  })
}

const connectionLimit = (requiredPlan: string) => ({
  code: 'plan_limit_reached',
  limit: 'connections.enabled',
  usage: 1,
  allowed: 1,
  requiredPlan,
  message: 'Your plan includes 1 connection.',
  billingUrl: '/settings/billing',
})

beforeEach(() => {
  billingState.canManageBilling = true
  billingState.trialOfferDays = null
  startTrial.mockReset()
})

describe('UpgradePromptHost', () => {
  it('offers an eligible owner the free trial next to the plans', () => {
    billingState.trialOfferDays = 14
    render(<UpgradePromptHost orgSlug="acme" />)
    deny(connectionLimit('team'))
    expect(screen.getByText(/no card needed/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'View plans' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Start 14-day free trial' }))
    expect(startTrial).toHaveBeenCalledTimes(1)
  })

  it('keeps the prompt open when the trial cannot start, and closes it when it does', () => {
    billingState.trialOfferDays = 14
    render(<UpgradePromptHost orgSlug="acme" />)
    deny(connectionLimit('team'))
    fireEvent.click(screen.getByRole('button', { name: 'Start 14-day free trial' }))
    const { onError, onSuccess } = startTrial.mock.calls[0][1]
    act(() => onError(new Error('Trials are not available right now.')))
    expect(screen.getByTestId('upgrade-prompt')).toBeInTheDocument()
    act(() => onSuccess())
    expect(screen.queryByTestId('upgrade-prompt')).not.toBeInTheDocument()
  })

  it.each([
    ['the trial is used up', connectionLimit('team'), true, null],
    ['the reader is not the owner', connectionLimit('team'), false, 14],
    ['only Enterprise is enough', connectionLimit('enterprise'), true, 14],
    [
      'the billing state is unverified',
      { code: 'billing_state_unverified', message: 'Unverified.', billingUrl: '/settings/billing' },
      true,
      14,
    ],
  ])('offers no trial when %s', (_reason, denial, owner, days) => {
    billingState.canManageBilling = owner
    billingState.trialOfferDays = days
    render(<UpgradePromptHost orgSlug="acme" />)
    deny(denial)
    expect(screen.getByTestId('upgrade-prompt')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /free trial/ })).not.toBeInTheDocument()
  })

  it('explains a feature denial and links owners to plans in a new tab', () => {
    billingState.canManageBilling = true
    render(<UpgradePromptHost orgSlug="acme" />)
    deny({
      code: 'feature_not_entitled',
      feature: 'alerts.linear',
      requiredPlan: 'team',
      message: 'Linear alerts requires the Team plan or higher.',
      billingUrl: '/settings/billing',
    })
    expect(screen.getByText('Linear alerts needs Team')).toBeInTheDocument()
    const link = screen.getByRole('link', { name: 'View plans' })
    expect(link).toHaveAttribute('href', '/acme/settings/billing')
    expect(link).toHaveAttribute('target', '_blank')
    expect(reportMock).toHaveBeenCalledWith({ feature: 'alerts.linear', limit: undefined })
  })

  it('asks non-owners to contact the owner at a capacity limit', () => {
    billingState.canManageBilling = false
    render(<UpgradePromptHost orgSlug="acme" />)
    deny({
      code: 'plan_limit_reached',
      limit: 'connections.enabled',
      usage: 5,
      allowed: 5,
      requiredPlan: 'business',
      message: 'Your plan includes 5 connections.',
      billingUrl: '/settings/billing',
    })
    expect(screen.getByText(/Ask your organization owner to upgrade/)).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'View plans' })).not.toBeInTheDocument()
  })

  it('sends owners above the largest self-serve plan to sales instead of the plans page', () => {
    billingState.canManageBilling = true
    render(<UpgradePromptHost orgSlug="acme" />)
    deny({
      code: 'plan_limit_reached',
      limit: 'connections.enabled',
      usage: 15,
      allowed: 15,
      requiredPlan: 'enterprise',
      message: 'Your plan includes 15 connections and all are in use.',
      billingUrl: '/settings/billing',
    })
    expect(screen.getByRole('link', { name: 'Contact us' })).toHaveAttribute(
      'href',
      expect.stringContaining('mailto:')
    )
    expect(screen.queryByRole('link', { name: 'View plans' })).not.toBeInTheDocument()
  })

  it('points an unverified billing state at the billing page rather than an upgrade', () => {
    billingState.canManageBilling = true
    render(<UpgradePromptHost orgSlug="acme" />)
    deny({
      code: 'billing_state_unverified',
      message: 'We could not verify this organization’s subscription.',
      billingUrl: '/settings/billing',
    })
    expect(screen.getByText('Billing status is being verified')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open Billing' })).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'View plans' })).not.toBeInTheDocument()
  })
})
