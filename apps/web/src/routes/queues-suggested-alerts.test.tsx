import { act, render, screen } from '@testing-library/react'
import type { ComponentType } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  areAlertRulesKnown,
  setAlertRulesKnown,
  setSuggestedAlertsDismissed,
} from '@/lib/suggested-alerts'

const { answers, connection } = vi.hoisted(() => ({
  answers: { queues: {} as Record<string, unknown>, rules: {} as Record<string, unknown> },
  connection: { canOperate: true },
}))

vi.mock('@tanstack/react-router', () => ({
  Link: () => null,
  createFileRoute: () => (options: Record<string, unknown>) => ({
    options,
    fullPath: '/',
    useSearch: () => ({ page: 1, q: '', status: '', sortBy: 'name', sortOrder: 'asc' }),
  }),
  useNavigate: () => vi.fn(),
  useParams: () => ({ orgSlug: 'acme', connectionId: 'conn-1' }),
}))
vi.mock('@durabull/analytics/browser', () => ({ trackEvent: vi.fn() }))
vi.mock('@/components/app-top-bar', () => ({ useAppTopBar: () => {} }))
vi.mock('@/components/queue-table', () => ({ QueueTable: () => <div>The table</div> }))
vi.mock('@/components/connection-provider', () => ({
  useConnection: () => ({ connections: [{ id: 'conn-1', enabled: true }], ...connection }),
}))
vi.mock('@/hooks/use-alerts', () => ({
  useConnectionAlertRules: (id: string | undefined) => (id ? answers.rules : waiting),
  useAlertDestinations: vi.fn(),
  useCreateAlertRule: vi.fn(),
  useSuggestedAlertFacts: vi.fn(),
}))
vi.mock('@/hooks/use-queues', () => ({
  QUEUE_SORT_FIELDS: ['name'],
  useQueues: () => answers.queues,
  useQueueDiscoveryStatus: () => ({ data: undefined }),
  useDiscoverQueues: () => ({ mutate: vi.fn(), isPending: false }),
}))

import { Route } from './$orgSlug.c.$connectionId.index'

const Page = (Route as unknown as { options: { component: ComponentType } }).options.component

const waiting = { isPending: true, failureCount: 0, data: undefined }
const rules = (...ids: string[]) => ({
  isPending: false,
  failureCount: 0,
  data: { rules: ids.map((id) => ({ id })) },
})
const queuesLoading = { isLoading: true, isPlaceholderData: false, error: null, data: undefined }
const queuesLoaded = { ...queuesLoading, isLoading: false, data: { queues: [], total: 3 } }

const table = () => screen.queryByText('The table')
const offer = () => screen.queryByRole('region', { name: 'Suggested alerts' })
const isBelow = () => offer()?.closest('.order-last') != null

function open() {
  const view = render(<Page />)
  const answer = (next: Partial<typeof answers>) => {
    Object.assign(answers, next)
    view.rerender(<Page />)
  }
  return Object.assign(answer, { leave: view.unmount })
}
const pass = (ms: number) => act(() => vi.advanceTimersByTime(ms))

beforeEach(() => {
  vi.useFakeTimers()
  localStorage.clear()
  setSuggestedAlertsDismissed('conn-1', false)
  setAlertRulesKnown('conn-1', false)
  connection.canOperate = true
  Object.assign(answers, { queues: queuesLoading, rules: waiting })
})
afterEach(() => {
  vi.useRealTimers()
})

describe('the offer of alerts on the queues page', () => {
  it('appears above the table, together with it, when the rules answer first', () => {
    const answer = open()
    answer({ rules: rules() })
    expect(offer()).toBeNull()
    answer({ queues: queuesLoaded })
    expect(table()).not.toBeNull()
    expect(offer()).not.toBeNull()
    expect(isBelow()).toBe(false)
  })

  it('appears above the table, together with it, when both answer at about the same time', () => {
    const answer = open()
    answer({ queues: queuesLoaded })
    pass(299)
    // Neither is there yet, so nothing that the user sees can move.
    expect(table()).toBeNull()
    expect(offer()).toBeNull()
    answer({ rules: rules() })
    expect(table()).not.toBeNull()
    expect(isBelow()).toBe(false)
    expect(offer()).not.toBeNull()
    const shown = table()
    pass(1000)
    expect(table()).toBe(shown)
    expect(isBelow()).toBe(false)
  })

  it('appears below the table when the rules answer late, and the table stays', () => {
    const answer = open()
    answer({ queues: queuesLoaded })
    pass(300)
    const shown = table()
    expect(shown).not.toBeNull()
    expect(offer()).toBeNull()
    answer({ rules: rules() })
    expect(isBelow()).toBe(true)
    expect(table()).toBe(shown)
  })

  it('does not wait for another try after a failure', () => {
    const answer = open()
    answer({ queues: queuesLoaded })
    pass(20)
    answer({ rules: { ...waiting, failureCount: 1 } })
    const shown = table()
    expect(shown).not.toBeNull()
    answer({ rules: rules() })
    expect(isBelow()).toBe(true)
    expect(table()).toBe(shown)
  })

  it('does not hide the table again when the queues reload', () => {
    const answer = open()
    answer({ queues: queuesLoaded })
    pass(300)
    const shown = table()
    answer({ queues: { ...queuesLoaded, isPlaceholderData: true } })
    answer({ queues: queuesLoaded })
    expect(table()).toBe(shown)
  })

  it('shows the table at once when the connection is known to have rules', () => {
    // An earlier visit, before the page was reloaded.
    const first = open()
    first({ rules: rules('rule-1') })
    expect(areAlertRulesKnown('conn-1')).toBe(true)
    first.leave()
    Object.assign(answers, { queues: queuesLoading, rules: waiting })

    const answer = open()
    answer({ queues: queuesLoaded })
    expect(table()).not.toBeNull()
    // Deleted elsewhere in the meantime.
    answer({ rules: rules() })
    expect(isBelow()).toBe(true)
    expect(areAlertRulesKnown('conn-1')).toBe(false)
  })

  it.each([
    ['the rules are still cached', () => Object.assign(answers, { rules: rules('rule-1') })],
    ['the offer was dismissed', () => setSuggestedAlertsDismissed('conn-1', true)],
    ['the user may only look', () => Object.assign(connection, { canOperate: false })],
  ])('shows the table at once when %s', (_, arrange) => {
    arrange()
    const answer = open()
    answer({ queues: queuesLoaded })
    expect(table()).not.toBeNull()
    expect(offer()).toBeNull()
  })
})
