import { QueryObserver } from '@tanstack/react-query'
import { createRootRoute } from '@tanstack/react-router'
import { expect, it, vi } from 'vitest'
import { connectionsQueryKey } from './components/connection-provider'
import { ApiError } from './lib/api'
import { getRouter } from './router'

vi.mock('./routeTree.gen', () => ({ routeTree: createRootRoute() }))

function setup() {
  const { queryClient } = getRouter().options.context as {
    queryClient: import('@tanstack/react-query').QueryClient
  }
  const refuse = (code: string, queryKey: string[] = ['queues', code]) =>
    queryClient
      .fetchQuery({ queryKey, queryFn: () => Promise.reject(new ApiError('No', 409, { code })) })
      .catch(() => {})
  return { queryClient, refuse }
}

it('loads the connections again once the server refuses one as suspended', async () => {
  const { queryClient, refuse } = setup()
  queryClient.setQueryData(connectionsQueryKey, { connections: [] })
  const isStale = () => queryClient.getQueryState(connectionsQueryKey)?.isInvalidated

  await refuse('connection_disabled')
  expect(isStale()).toBe(false)
  await refuse('connection_unreachable')
  expect(isStale()).toBe(true)
})

it('does not repeat the refused request when it is stored below the connections', async () => {
  const { queryClient } = setup()
  const discover = vi.fn(() =>
    Promise.reject(new ApiError('No', 409, { code: 'connection_unreachable' }))
  )
  const observer = new QueryObserver(queryClient, {
    queryKey: [...connectionsQueryKey, 'c1', 'queue-discovery'],
    queryFn: discover,
  })
  const stop = observer.subscribe(() => {})
  await new Promise((resolve) => setTimeout(resolve, 50))
  stop()
  expect(discover).toHaveBeenCalledOnce()
})

it('does not settle for a list that was asked for before the suspension', async () => {
  const { queryClient, refuse } = setup()
  queryClient.setQueryData(connectionsQueryKey, 'old')
  const answers: Array<(list: string) => void> = []
  const observer = new QueryObserver(queryClient, {
    queryKey: connectionsQueryKey,
    queryFn: () => new Promise<string>((resolve) => answers.push(resolve)),
    staleTime: 60_000,
  })
  const stop = observer.subscribe(() => {})
  void observer.refetch()
  await vi.waitFor(() => expect(answers).toHaveLength(1))

  await refuse('connection_unreachable')
  await vi.waitFor(() => expect(answers).toHaveLength(2))
  answers[0]('usable')
  answers[1]('suspended')
  await vi.waitFor(() => expect(queryClient.getQueryData(connectionsQueryKey)).toBe('suspended'))
  stop()
})
