import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './tests',
  testMatch: 'hosting.spec.ts',
  timeout: 30000,
  use: {
    baseURL: 'http://localhost:6016',
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
  webServer: {
    command:
      'PORT=6016 DATABASE_URL="" DURABULL_AUTHLESS=true DURABULL_ENV_CONNECTIONS=false DURABULL_BACKGROUND_ENABLED=false DURABULL_PGLITE_DIR=/tmp/durabull-storybook-hosting-pglite bun ../web/server.ts',
    url: 'http://localhost:6016',
    reuseExistingServer: !process.env.CI,
  },
})
