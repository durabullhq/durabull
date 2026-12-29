import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useStartTrial } from './use-billing'

const { post } = vi.hoisted(() => ({ post: vi.fn() }))

vi.mock('@/lib/api', () => ({
  api: { billing: { checkout: { $post: post } } },
  handleRes: async (response: unknown) => response,
}))

const CHECKOUT = 'https://checkout.stripe.com/c/session'

function wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
}

function fakeTab() {
  return { opener: window, closed: false, close: vi.fn(), location: { replace: vi.fn() } }
}

describe('useStartTrial', () => {
  beforeEach(() => post.mockReset().mockResolvedValue({ url: CHECKOUT, reused: false }))
  afterEach(() => vi.restoreAllMocks())

  it('opens Checkout in a tab of its own, without giving it access to this page', async () => {
    const tab = fakeTab()
    vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window)
    const { result } = renderHook(() => useStartTrial(), { wrapper })
    await act(() => result.current.mutateAsync())
    expect(post).toHaveBeenCalledWith({
      json: { plan: 'business', interval: 'month', trial: true },
    })
    expect(tab.opener).toBeNull()
    expect(tab.location.replace).toHaveBeenCalledWith(CHECKOUT)
  })

  describe('on this page', () => {
    const assign = vi.fn()
    beforeEach(() => {
      assign.mockReset()
      vi.stubGlobal('location', { ...window.location, assign })
    })
    afterEach(() => vi.unstubAllGlobals())

    it('opens Checkout when the browser blocked the new tab', async () => {
      vi.spyOn(window, 'open').mockReturnValue(null)
      const { result } = renderHook(() => useStartTrial(), { wrapper })
      await act(() => result.current.mutateAsync())
      expect(assign).toHaveBeenCalledWith(CHECKOUT)
    })

    it('stays put when the person closed the new tab meanwhile', async () => {
      const tab = { ...fakeTab(), closed: true }
      vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window)
      const { result } = renderHook(() => useStartTrial(), { wrapper })
      await act(() => result.current.mutateAsync())
      expect(assign).not.toHaveBeenCalled()
      expect(tab.location.replace).not.toHaveBeenCalled()
    })
  })

  it('closes the empty tab again when the server refuses', async () => {
    const tab = fakeTab()
    vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window)
    post.mockRejectedValue(new Error('refused'))
    const { result } = renderHook(() => useStartTrial(), { wrapper })
    await act(() => expect(result.current.mutateAsync()).rejects.toThrow('refused'))
    expect(tab.close).toHaveBeenCalled()
    expect(tab.location.replace).not.toHaveBeenCalled()
  })
})
