import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, waitFor } from '@testing-library/react'
import { useSyncExternalStore } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

interface SessionState {
  data: {
    user: { id: string; email: string; name: string }
    session: { id: string; activeOrganizationId?: string }
  } | null
  isPending: boolean
}

const { sessionStore, configGetMock } = vi.hoisted(() => {
  const listeners = new Set<() => void>()
  let state: SessionState = { data: null, isPending: true }

  return {
    // Stands in for the better-auth session store: one value shared by every useSession call.
    sessionStore: {
      get: () => state,
      set: (next: SessionState) => {
        state = next
        for (const listener of listeners) listener()
      },
      subscribe: (listener: () => void) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    },
    configGetMock: vi.fn(),
  }
})

vi.mock('@durabull/auth/client', () => ({
  authClient: {
    useSession: () => ({
      ...useSyncExternalStore(sessionStore.subscribe, sessionStore.get),
      refetch: vi.fn(),
    }),
  },
}))
vi.mock('@durabull/analytics/client', () => ({
  identifyUser: vi.fn(),
  resetIdentity: vi.fn(),
}))
vi.mock('@/lib/api', () => ({
  api: { app: { config: { $get: configGetMock } } },
}))

import { appConfigQueryKey } from '@/hooks/use-app-config'
import { useAppMode } from '@/hooks/use-app-mode'
import { useAuth } from '@/hooks/use-auth'

const CONSUMER_COUNT = 12

function signedIn(id: string, activeOrganizationId?: string): SessionState {
  return {
    data: {
      user: { id, email: `${id}@example.com`, name: id },
      session: { id: `session-${id}`, activeOrganizationId },
    },
    isPending: false,
  }
}

const SIGNED_OUT: SessionState = { data: null, isPending: false }

function AuthConsumer() {
  const { user } = useAuth()
  return <span>{user?.id ?? 'signed-out'}</span>
}

function createQueryClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } })
}

function App({ queryClient, consumers }: { queryClient: QueryClient; consumers: number }) {
  return (
    <QueryClientProvider client={queryClient}>
      {Array.from({ length: consumers }, (_, index) => (
        <AuthConsumer key={index} />
      ))}
    </QueryClientProvider>
  )
}

async function setSession(state: SessionState) {
  await act(async () => sessionStore.set(state))
}

/** Lets pending refetches start and finish, so an extra request would be counted. */
async function settle(queryClient: QueryClient) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20))
  })
  await waitFor(() => expect(queryClient.isFetching()).toBe(0))
}

describe('useAuth app config sync', () => {
  beforeEach(() => {
    sessionStore.set({ data: null, isPending: true })
    configGetMock.mockReset().mockImplementation(async () => ({
      ok: true,
      json: async () => ({ authless: false }),
    }))
  })

  it('refetches the app config once after sign-in, however many components use it', async () => {
    const queryClient = createQueryClient()
    render(<App queryClient={queryClient} consumers={CONSUMER_COUNT} />)
    await settle(queryClient)
    expect(configGetMock).toHaveBeenCalledTimes(1)

    await setSession(signedIn('user-1'))
    await settle(queryClient)

    expect(configGetMock).toHaveBeenCalledTimes(2)
  })

  it('does not refetch when more components mount for the same user', async () => {
    const queryClient = createQueryClient()
    const view = render(<App queryClient={queryClient} consumers={1} />)
    await settle(queryClient)
    await setSession(signedIn('user-1'))
    await settle(queryClient)
    expect(configGetMock).toHaveBeenCalledTimes(2)

    view.rerender(<App queryClient={queryClient} consumers={CONSUMER_COUNT} />)
    await settle(queryClient)
    view.rerender(<App queryClient={queryClient} consumers={0} />)
    view.rerender(<App queryClient={queryClient} consumers={CONSUMER_COUNT} />)
    await settle(queryClient)

    expect(configGetMock).toHaveBeenCalledTimes(2)
  })

  it('refetches once when the same user signs out and in again', async () => {
    const queryClient = createQueryClient()
    render(<App queryClient={queryClient} consumers={CONSUMER_COUNT} />)
    await setSession(signedIn('user-1'))
    await settle(queryClient)
    configGetMock.mockClear()

    await setSession(SIGNED_OUT)
    await settle(queryClient)
    expect(configGetMock).not.toHaveBeenCalled()

    await setSession(signedIn('user-1'))
    await settle(queryClient)

    expect(configGetMock).toHaveBeenCalledTimes(1)
  })

  it('refetches once when another user signs in', async () => {
    const queryClient = createQueryClient()
    render(<App queryClient={queryClient} consumers={CONSUMER_COUNT} />)
    await setSession(signedIn('user-1'))
    await settle(queryClient)
    configGetMock.mockClear()

    await setSession(signedIn('user-2'))
    await settle(queryClient)

    expect(configGetMock).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['once', true, 1],
    ['not', false, 0],
  ])('refetches %s when the organization changes and the config by organization is %s', async (_, byOrganization, requests) => {
    configGetMock.mockImplementation(async () => ({
      ok: true,
      json: async () => ({ authless: false, connectorsByOrganization: byOrganization }),
    }))
    const queryClient = createQueryClient()
    render(<App queryClient={queryClient} consumers={CONSUMER_COUNT} />)
    await setSession(signedIn('user-1', 'org-1'))
    await settle(queryClient)
    configGetMock.mockClear()

    await setSession(signedIn('user-1', 'org-2'))
    await settle(queryClient)

    expect(configGetMock).toHaveBeenCalledTimes(requests)
  })

  it('does not show what the config said about another organization or user', async () => {
    const answers: Array<() => void> = []
    let connectors = true
    configGetMock.mockImplementation(async () => {
      const config = { authless: false, connectorsByOrganization: true, connectors }
      if (!connectors) await new Promise<void>((resolve) => answers.push(resolve))
      return { ok: true, json: async () => config }
    })
    function Option() {
      const { connectors: offered } = useAppMode()
      return <p>{offered ? 'offered' : 'not offered'}</p>
    }
    const queryClient = createQueryClient()
    const view = render(
      <QueryClientProvider client={queryClient}>
        <AuthConsumer />
        <Option />
      </QueryClientProvider>
    )
    await setSession(signedIn('user-1', 'org-1'))
    await settle(queryClient)
    expect(view.getByText('offered')).toBeInTheDocument()

    connectors = false
    await setSession(signedIn('user-1', 'org-2'))
    // The answer for the new organization is not there yet.
    expect(answers).toHaveLength(1)
    expect(await view.findByText('not offered')).toBeInTheDocument()
    await act(async () => answers.shift()?.())
    await settle(queryClient)

    connectors = true
    await setSession(signedIn('user-1', 'org-1'))
    await settle(queryClient)
    expect(view.getByText('offered')).toBeInTheDocument()
    await setSession(SIGNED_OUT)
    expect(await view.findByText('not offered')).toBeInTheDocument()
  })

  it('nor when the answer for the user before arrives after the sign-out', async () => {
    const config = { authless: false, connectorsByOrganization: true, connectors: true }
    configGetMock.mockImplementation(async () => ({ ok: true, json: async () => config }))
    function Option() {
      const { connectors: offered } = useAppMode()
      return <p>{offered ? 'offered' : 'not offered'}</p>
    }
    const queryClient = createQueryClient()
    const view = render(
      <QueryClientProvider client={queryClient}>
        <AuthConsumer />
        <Option />
      </QueryClientProvider>
    )
    await setSession(signedIn('user-1', 'org-1'))
    await settle(queryClient)
    await setSession(SIGNED_OUT)
    // What a request that was on its way leaves behind.
    await act(async () => queryClient.setQueryData(appConfigQueryKey, config))
    configGetMock.mockImplementation(() => new Promise(() => {}))
    await setSession(signedIn('user-2', 'org-2'))
    expect(await view.findByText('not offered')).toBeInTheDocument()
  })

  it.each([
    ['signs out', SIGNED_OUT],
    ['is replaced by another one', signedIn('user-2')],
  ])('forgets what was loaded for a user who %s', async (_, next) => {
    const queryClient = createQueryClient()
    render(<App queryClient={queryClient} consumers={CONSUMER_COUNT} />)
    await setSession(signedIn('user-1', 'org-1'))
    await settle(queryClient)
    queryClient.setQueryData(['organizations', 'list'], [{ slug: 'first' }])
    await queryClient.fetchQuery({
      queryKey: ['invitation', 'one'],
      queryFn: () => 'for everyone',
      meta: { sameForEveryUser: true },
    })
    let answer: (value: string) => void = () => {}
    const pending = queryClient
      .fetchQuery({
        queryKey: ['late'],
        queryFn: () =>
          new Promise<string>((resolve) => {
            answer = resolve
          }),
      })
      .catch(() => {})

    // Another organization of the same user: nothing to forget here.
    await setSession(signedIn('user-1', 'org-2'))
    expect(queryClient.getQueryData(['organizations', 'list'])).toBeDefined()

    await setSession(next)
    answer('of the first user')
    await Promise.race([pending, new Promise((resolve) => setTimeout(resolve, 20))])

    expect(queryClient.getQueryData(['organizations', 'list'])).toBeUndefined()
    expect(queryClient.getQueryData(['late'])).toBeUndefined()
    expect(queryClient.getQueryData(appConfigQueryKey)).toBeDefined()
    expect(queryClient.getQueryData(['invitation', 'one'])).toBe('for everyone')
  })

  it('syncs each query client on its own', async () => {
    const first = createQueryClient()
    const second = createQueryClient()
    sessionStore.set(signedIn('user-1'))

    for (const queryClient of [first, second]) {
      queryClient.setQueryData(appConfigQueryKey, { authless: false })
      render(<App queryClient={queryClient} consumers={CONSUMER_COUNT} />)
      await settle(queryClient)
    }

    expect(configGetMock).toHaveBeenCalledTimes(2)
  })
})
