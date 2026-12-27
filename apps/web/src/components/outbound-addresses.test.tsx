import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { OutboundAddresses } from '@/components/outbound-addresses'

const mocks = vi.hoisted(() => ({ config: {} as { outboundAddresses?: string[] } }))

vi.mock('@/hooks/use-app-config', () => ({
  useAppConfig: () => ({ config: mocks.config, isLoading: false }),
}))

describe('OutboundAddresses', () => {
  beforeEach(() => {
    mocks.config = {}
  })

  it('shows nothing when no address is listed, or the API does not know the field yet', () => {
    const { container, rerender } = render(<OutboundAddresses />)
    expect(container).toBeEmptyDOMElement()

    mocks.config = { outboundAddresses: [] }
    rerender(<OutboundAddresses />)
    expect(container).toBeEmptyDOMElement()
  })

  it('shows the addresses and copies one per line', async () => {
    mocks.config = { outboundAddresses: ['203.0.113.7', '198.51.100.0/24'] }
    const user = userEvent.setup()
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue()
    render(<OutboundAddresses />)

    expect(screen.getByText('203.0.113.7, 198.51.100.0/24')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Copy outbound addresses' }))
    expect(writeText).toHaveBeenCalledWith('203.0.113.7\n198.51.100.0/24')
  })
})
