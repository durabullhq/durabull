import { beforeEach, describe, expect, it, vi } from 'vitest'

const { getRouter, initializeTelemetry, startDemo } = vi.hoisted(() => ({
  getRouter: vi.fn(),
  initializeTelemetry: vi.fn(),
  startDemo: vi.fn(),
}))
vi.mock('./router', () => ({ getRouter }))
vi.mock('./lib/initialize-telemetry', () => ({ initializeTelemetry }))
vi.mock('./demo/start', () => ({ startDemo }))
vi.mock('@tanstack/react-router', () => ({ RouterProvider: () => null }))

async function load(path: string) {
  window.history.replaceState(null, '', path)
  document.body.innerHTML = '<div id="root"></div>'
  await import('./main')
}

beforeEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
})

describe('starting the dashboard', () => {
  it('starts the demo instead of the app, without telemetry', async () => {
    await load('/~demo/acme/alerts')
    await vi.waitFor(() => expect(startDemo).toHaveBeenCalledOnce())
    expect(getRouter).not.toHaveBeenCalled()
    expect(initializeTelemetry).not.toHaveBeenCalled()
  })

  it.each([
    '/',
    '/demo',
    '/demo/c/x/queues',
    '/acme',
  ])('starts the real app at %s', async (path) => {
    await load(path)
    expect(getRouter).toHaveBeenCalledOnce()
    expect(initializeTelemetry).toHaveBeenCalledOnce()
    expect(startDemo).not.toHaveBeenCalled()
  })
})
