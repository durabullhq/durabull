import { createRootRoute } from '@tanstack/react-router'
import { expect, it, vi } from 'vitest'
import { connectionsQueryKey } from './components/connection-provider'
import { ApiError } from './lib/api'
import { getRouter } from './router'

vi.mock('./routeTree.gen', () => ({ routeTree: createRootRoute() }))

it('loads the connections again once the server refuses one as suspended', async () => {
  const { queryClient } = getRouter().options.context as {
    queryClient: import('@tanstack/react-query').QueryClient
  }
  queryClient.setQueryData(connectionsQueryKey, { connections: [] })
  const isStale = () => queryClient.getQueryState(connectionsQueryKey)?.isInvalidated
  const fail = (code: string) =>
    queryClient
      .fetchQuery({
        queryKey: ['queues', code],
        queryFn: () => Promise.reject(new ApiError('No', 409, { code })),
      })
      .catch(() => {})

  await fail('connection_disabled')
  expect(isStale()).toBe(false)
  await fail('connection_unreachable')
  expect(isStale()).toBe(true)
})
