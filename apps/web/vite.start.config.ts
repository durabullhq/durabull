import { cp, mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tanstackStart } from '@tanstack/react-start/plugin/vite'
import mdx from 'fumadocs-mdx/vite'
import { defineConfig, loadEnv, type Plugin } from 'vite'
import * as contentConfig from './marketing-source.config'
import spa from './vite.config'

function copyMarketingPublicPlugin(): Plugin {
  const webRoot = resolve(import.meta.dirname)
  return {
    name: 'durabull-marketing-public',
    async closeBundle() {
      const target = join(webRoot, 'dist-start/marketing-public')
      await mkdir(target, { recursive: true })
      await cp(join(webRoot, '.marketing-public'), target, { recursive: true })
    },
  }
}

// Unified TanStack Start build serving public SSR pages + dashboard + native API.
// Render, Electron, and self-hosted SPA keep using vite.config.ts -> dist/.
export default defineConfig(({ mode }) => {
  const environment = {
    ...loadEnv(mode, resolve(import.meta.dirname, '../..'), ''),
    ...process.env,
  }
  const first = (...keys: string[]) => keys.map((key) => environment[key]?.trim()).find(Boolean)
  const publicEnvironment = {
    WEB_APP_URL: first('NEXT_PUBLIC_WEB_APP_URL', 'APP_BASE_URL') || 'https://app.durabull.io',
    SITE_URL: first('NEXT_PUBLIC_SITE_URL') || 'https://durabull.io',
    POSTHOG_KEY: first('NEXT_PUBLIC_POSTHOG_KEY', 'POSTHOG_KEY') || '',
    GA_MEASUREMENT_ID: first('NEXT_PUBLIC_GA_MEASUREMENT_ID', 'GA_MEASUREMENT_ID') || '',
  }
  return {
    ...spa,
    resolve: { alias: {} },
    define: {
      ...spa.define,
      __DURABULL_START__: 'true',
      ...Object.fromEntries(
        Object.entries(publicEnvironment).map(([name, value]) => [
          `process.env.NEXT_PUBLIC_${name}`,
          JSON.stringify(value),
        ])
      ),
    },
    build: { outDir: 'dist-start' },
    plugins: [
      copyMarketingPublicPlugin(),
      mdx(contentConfig, {
        configPath: './marketing-source.config.ts',
        outDir: './.marketing-source',
      }),
      ...(spa.plugins ?? []).slice(1, -1),
      tanstackStart({ router: { routeFileIgnorePattern: '\\.(test|spec)\\.' } }),
      ...(spa.plugins ?? []).slice(-1),
    ],
  }
})
