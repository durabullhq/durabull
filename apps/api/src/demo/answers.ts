import type { DemoConfig } from './config'

/** The page shows that the demo is over. */
export const NO_VISIT = {
  error: 'This demo has ended.',
  code: 'demo_ended',
  message: 'This demo has ended.',
} as const

export const NO_OTHER_VISIT = {
  error: 'No new demo is available right now. This one goes on.',
  code: 'demo_busy',
  message: 'No new demo is available right now. This one goes on.',
} as const

export const RESTRICTED = {
  error: 'Not part of the demo',
  code: 'demo_restricted',
  message: 'That is switched off in the demo.',
} as const

/** With `__Host-` a browser only takes it from this very host, and sends it nowhere else. */
export const demoCookieName = (config: DemoConfig) =>
  config.origin.startsWith('https:') ? '__Host-durabull_demo' : 'durabull_demo'
