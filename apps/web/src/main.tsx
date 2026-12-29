import { RouterProvider } from '@tanstack/react-router'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { isDemo } from './lib/demo'
import { initializeTelemetry } from './lib/initialize-telemetry'
import { getRouter } from './router'
import './styles.css'

const rootElement = document.getElementById('root')
if (!rootElement) throw new Error('Root element not found')

if (isDemo()) {
  void import('./demo/start').then(({ startDemo }) => startDemo(rootElement))
} else {
  const router = getRouter()
  initializeTelemetry()

  createRoot(rootElement).render(
    <StrictMode>
      <RouterProvider router={router} />
    </StrictMode>
  )
}
