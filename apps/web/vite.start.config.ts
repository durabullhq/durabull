import { resolve } from 'node:path'
import { tanstackStart } from '@tanstack/react-start/plugin/vite'
import mdx from 'fumadocs-mdx/vite'
import { defineConfig, loadEnv } from 'vite'
import { marketingPlugin } from './marketing/plugin'
import * as contentConfig from './marketing-source.config'
import spa from './vite.config'

// Opt-in during migration. Render and Electron keep using vite.config.ts/dist.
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
    // Shared public components use adapters, including during Vite's SSR development path.
    ssr: { noExternal: ['next', '@next/third-parties'] },
    optimizeDeps: { exclude: ['next', '@next/third-parties'] },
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
      marketingPlugin(),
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
