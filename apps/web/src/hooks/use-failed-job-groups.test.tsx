import { focusManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import type { PropsWithChildren } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/lib/api'
import {
  useFailedJobGroups,
  useJobs,
  useRemoveJobs,
  useRetryFailedJobGroup,
  useRetryJobs,
} from './use-queues'

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  retry: vi.fn(),
  other: vi.fn(),
  fetchApi: vi.fn(),
  handleUnauthorized: vi.fn(),
}))

vi.mock('@tanstack/react-router', () => ({ useParams: () => ({ connectionId: 'c' }) }))
vi.mock('@durabull/analytics/browser', () => ({ trackEvent: vi.fn() }))
vi.mock('@/components/connection-provider', () => ({
  useConnection: () => ({ connectionId: 'c' }),
}))
vi.mock('@/lib/unauthorized', async (original) => ({
  ...(await original<typeof import('@/lib/unauthorized')>()),
  handleUnauthorized: mocks.handleUnauthorized,
}))
vi.mock('@/lib/api', async (original) => ({
  ...(await original<typeof import('@/lib/api')>()),
  api: {
    c: {
      ':connectionId': {
        queues: {
          ':queueName': {
            'failed-groups': { $get: mocks.list, retry: { $post: mocks.retry } },
            jobs: { remove: { $post: mocks.other }, retry: { $post: mocks.other } },
          },
        },
      },
    },
  },
  handleRes: async (value: unknown) => value,
  fetchApi: mocks.fetchApi,
}))

const group = { failures: ['abcdefghij', 'klmnopqrst'], firstSeen: 1, lastSeen: 9 }

describe('failed job groups with a real query client', () => {
  let queryClient: QueryClient
  const wrapper = ({ children }: PropsWithChildren) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
  const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)))

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.list.mockResolvedValue({ groups: [] })
    mocks.retry.mockResolvedValue({ requested: 2, retried: 2, skipped: 0 })
    mocks.other.mockResolvedValue({ success: true })
    // Everything is stale at once, so only the hook's own settings can hold a request back.
    queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: 0 } } })
  })
  afterEach(() => {
    focusManager.setFocused(undefined)
    queryClient.clear()
  })

  it('does not read again when the window gets the focus', async () => {
    const { result } = renderHook(() => useFailedJobGroups('emails'), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    await act(() => queryClient.invalidateQueries({ refetchType: 'none' }))

    act(() => focusManager.setFocused(false))
    act(() => focusManager.setFocused(true))
    await settle()

    expect(mocks.list).toHaveBeenCalledTimes(1)
  })

  it('sends the confirmed failures and reads an open listing again, once', async () => {
    const { result } = renderHook(
      () => ({ groups: useFailedJobGroups('emails'), retry: useRetryFailedJobGroup() }),
      { wrapper }
    )
    await waitFor(() => expect(result.current.groups.isSuccess).toBe(true))

    await act(() => result.current.retry.mutateAsync({ queueName: 'emails', group }))
    await settle()

    expect(mocks.retry).toHaveBeenCalledWith({
      param: { connectionId: 'c', queueName: 'emails' },
      json: { failures: group.failures, oldest: 1, newest: 9 },
    })
    expect(mocks.list).toHaveBeenCalledTimes(2)
  })

  it('reads an open listing again after jobs were removed or retried elsewhere', async () => {
    const { result } = renderHook(
      () => ({
        groups: useFailedJobGroups('emails'),
        remove: useRemoveJobs(),
        retry: useRetryJobs(),
      }),
      { wrapper }
    )
    await waitFor(() => expect(result.current.groups.isSuccess).toBe(true))

    await act(() => result.current.remove.mutateAsync({ queueName: 'emails', jobIds: ['1'] }))
    await waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(2))
    await act(() => result.current.retry.mutateAsync({ queueName: 'emails', jobIds: ['1'] }))
    await waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(3))
  })

  it('ends a dead session at the first answer, and never repeats a failed read', async () => {
    mocks.list.mockRejectedValue(new ApiError('Unauthorized', 401))
    const first = renderHook(() => useFailedJobGroups('emails'), { wrapper })
    await waitFor(() => expect(first.result.current.isError).toBe(true))
    expect(mocks.handleUnauthorized).toHaveBeenCalledTimes(1)

    mocks.list.mockRejectedValue(new ApiError('Redis is away', 500))
    const second = renderHook(() => useFailedJobGroups('other'), { wrapper })
    await waitFor(() => expect(second.result.current.isError).toBe(true))
    expect(mocks.handleUnauthorized).toHaveBeenCalledTimes(1)
    expect(mocks.list).toHaveBeenCalledTimes(2)

    mocks.retry.mockRejectedValue(new ApiError('Unauthorized', 401))
    const retry = renderHook(() => useRetryFailedJobGroup(), { wrapper })
    await act(() =>
      retry.result.current.mutateAsync({ queueName: 'emails', group }).catch(() => {})
    )
    expect(mocks.handleUnauthorized).toHaveBeenCalledTimes(2)
  })

  it('does not read a disabled job list, not even after a change', async () => {
    renderHook(() => useJobs('emails', { status: 'failed' }, { enabled: false }), { wrapper })
    await act(() => queryClient.invalidateQueries({ queryKey: ['jobs', 'c', 'emails'] }))
    await settle()
    expect(mocks.fetchApi).not.toHaveBeenCalled()
  })
})
