import { createStart } from '@tanstack/react-start'

// Dashboard data stays in the existing browser query/auth flow. Public marketing
// routes will opt into SSR independently as they are migrated.
export const startInstance = createStart(() => ({ defaultSsr: false }))
