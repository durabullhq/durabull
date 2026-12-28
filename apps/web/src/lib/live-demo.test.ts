import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { openLiveDemo } from './live-demo'
import { handleUnauthorized } from './unauthorized'

const fetchApi = vi.hoisted(() => vi.fn())
vi.mock('@/lib/api', () => ({ fetchApi }))

const ended = Object.assign(new Error('This demo has ended.'), { status: 401, code: 'demo_ended' })
const location = { pathname: '/shop/queues', href: '' }

beforeEach(() => {
  location.href = ''
  vi.stubGlobal('location', location)
})
afterEach(() => vi.unstubAllGlobals())

it('stays on the page while a new demo is opened, and only then', async () => {
  let fail = (_: Error) => {}
  fetchApi.mockReturnValue(
    new Promise((_, reject) => {
      fail = reject
    })
  )
  const opening = openLiveDemo()
  // The old visit is over by now, so whatever the page asks for in the meantime is refused.
  handleUnauthorized(ended)
  expect(location.href).toBe('')

  fail(new Error('No connection'))
  await expect(opening).rejects.toThrow('No connection')
  handleUnauthorized(ended)
  expect(location.href).toBe('/?demo=ended')
})
