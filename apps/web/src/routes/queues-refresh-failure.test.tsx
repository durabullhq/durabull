import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { type ComponentType, type ReactNode, useState } from 'react'
import { describe, expect, it, vi } from 'vitest'

const { queues } = vi.hoisted(() => ({ queues: { current: {} as Record<string, unknown> } }))

vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (options: Record<string, unknown>) => ({
    options,
    fullPath: '/',
    useSearch: () => ({ page: 1, q: '', status: '', sortBy: 'name', sortOrder: 'asc' }),
  }),
  useNavigate: () => vi.fn(),
  useParams: () => ({ orgSlug: 'acme', connectionId: 'conn-1' }),
}))
vi.mock('@/components/app-top-bar', () => ({ useAppTopBar: () => {} }))
vi.mock('@/components/queue-table', () => ({ QueueTable: () => <div>The table</div> }))
// Stands for the open dialog: what the user chose lives in its state.
vi.mock('@/components/alerts/suggested-alerts', () => ({
  SuggestedAlerts: ({ children }: { children: (isUndecided: boolean) => ReactNode }) => {
    const [on, setOn] = useState(false)
    return (
      <>
        <input type="checkbox" checked={on} onChange={() => setOn(!on)} />
        {children(false)}
      </>
    )
  },
}))
vi.mock('@/hooks/use-queues', () => ({
  QUEUE_SORT_FIELDS: ['name'],
  useQueues: () => queues.current,
  useQueueDiscoveryStatus: () => ({ data: undefined }),
  useDiscoverQueues: () => ({ mutate: vi.fn(), isPending: false }),
}))

import { Route } from './$orgSlug.c.$connectionId.index'

const Page = (Route as unknown as { options: { component: ComponentType } }).options.component
const loaded = {
  isLoading: false,
  isPlaceholderData: false,
  error: null,
  data: { queues: [], total: 3 },
}

describe('queues page', () => {
  it('keeps what is on it when a background refresh fails, and says so', async () => {
    const user = userEvent.setup()
    queues.current = loaded
    const { rerender } = render(<Page />)
    await user.click(screen.getByRole('checkbox'))

    queues.current = { ...loaded, error: new Error('Redis is away') }
    rerender(<Page />)
    expect(screen.getByRole('checkbox')).toBeChecked()
    expect(screen.getByText('The table')).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent(/could not be refreshed.*Redis is away/)

    queues.current = loaded
    rerender(<Page />)
    expect(screen.getByRole('checkbox')).toBeChecked()
    expect(screen.queryByText(/could not be refreshed/)).toBeNull()
  })

  it('shows the error page when the queues never loaded', () => {
    queues.current = { isLoading: false, error: new Error('Redis is away'), data: undefined }
    render(<Page />)
    expect(screen.getByText('Failed to load queues')).toBeInTheDocument()
  })
})
