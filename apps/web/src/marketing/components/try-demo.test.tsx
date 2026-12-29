import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const captureOnSite = vi.hoisted(() => vi.fn())
vi.mock('@/marketing/lib/site-analytics', () => ({ captureOnSite }))

async function open(answer: () => Response) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => answer())
  )
  const { TryDemo } = await import('./try-demo')
  render(<TryDemo />)
}

beforeEach(() => {
  vi.resetModules()
  captureOnSite.mockClear()
})
afterEach(() => vi.unstubAllGlobals())

it('opens a live demo account where the server offers them', async () => {
  await open(() => Response.json({ liveDemoUrl: 'https://demo.example.com' }))
  const button = await screen.findByRole('button', { name: 'Try the demo' })
  const form = button.closest('form')
  expect(form).toHaveAttribute('method', 'post')
  expect(form).toHaveAttribute('action', 'https://demo.example.com/api/demo/start')
})

it('opens one account for a double click', async () => {
  await open(() => Response.json({ liveDemoUrl: 'https://demo.example.com' }))
  const form = (await screen.findByRole('button', { name: 'Try the demo' })).closest('form')
  if (!form) throw new Error('No form')
  // `fireEvent` returns false when the page prevents what the browser would do.
  expect(fireEvent.submit(form)).toBe(true)
  expect(fireEvent.submit(form)).toBe(false)
  expect(captureOnSite).toHaveBeenCalledExactlyOnceWith('demo_opened', {
    demo_kind: 'live',
    demo_placement: 'hero',
  })
})

it.each([
  ['the server has none', () => Response.json({ liveDemoUrl: null })],
  ['the server does not answer', () => new Response('Not found', { status: 404 })],
])('opens the demo in the browser when %s', async (_reason, answer) => {
  await open(answer)
  await Promise.resolve()
  const link = screen.getByRole('link', { name: 'Try the demo' })
  expect(link.getAttribute('href')).toMatch(/\/~demo\/?$/)
  link.addEventListener('click', (event) => event.preventDefault())
  fireEvent.click(link)
  expect(captureOnSite).toHaveBeenCalledExactlyOnceWith('demo_opened', {
    demo_kind: 'browser',
    demo_placement: 'hero',
  })
  expect(screen.queryByRole('button')).not.toBeInTheDocument()
})
