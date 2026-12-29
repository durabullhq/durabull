import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { StorybookConfig } from '@storybook/react-vite'
import tailwindcss from '@tailwindcss/vite'
import { mcpAppPlugin } from './mcp-app-plugin'

const root = fileURLToPath(new URL('../../..', import.meta.url))
const local = (name: string) => path.join(root, 'apps/storybook/src/mocks', name)
const config: StorybookConfig = {
  // The connector is not launched: its stories name an image and a package that do not exist yet
  // (docs/launch/private-redis-connector). CI and local builds still include them.
  stories: process.env.DURABULL_PUBLIC_CATALOG
    ? ['../src/stories/**/!(connections-private-redis-connector).stories.@(ts|tsx)']
    : ['../src/stories/**/*.stories.@(ts|tsx)'],
  addons: ['@storybook/addon-docs', '@storybook/addon-a11y'],
  framework: '@storybook/react-vite',
  staticDirs: ['../public', '../../web/public-marketing', '../../web/public'],
  // project.json would publish when Storybook was first set up on the building machine.
  core: { disableTelemetry: true, disableProjectJson: true },
  typescript: { reactDocgen: 'react-docgen' },
  async viteFinal(config) {
    config.plugins = [...(config.plugins ?? []), tailwindcss(), mcpAppPlugin(root)]
    config.resolve = {
      ...config.resolve,
      alias: [
        // The catalog previews dashboard routes via the SPA route tree.
        {
          find: '@/routeTree.gen',
          replacement: path.join(root, 'apps/web/src/routeTree.spa.gen.ts'),
        },
        { find: '@/hooks/use-electron-shell', replacement: local('desktop.ts') },
        { find: '@durabull/auth/client', replacement: local('auth.ts') },
        { find: /^@durabull\/analytics\/(browser|client)$/, replacement: local('analytics.ts') },
        { find: /^@\//, replacement: `${root}/apps/web/src/` },
      ],
      dedupe: ['react', 'react-dom'],
    }
    config.define = {
      ...config.define,
      __DURABULL_APP_VERSION__: JSON.stringify('storybook'),
      __DURABULL_BUILD_ID__: JSON.stringify('public-preview'),
      __DURABULL_BUILD_TIME__: 'null',
      'process.env.PUBLIC_WEB_APP_URL': JSON.stringify('https://app.durabull.io'),
      'process.env.PUBLIC_SITE_URL': JSON.stringify('https://durabull.io'),
    }
    config.esbuild = { ...config.esbuild, jsx: 'automatic', jsxImportSource: 'react' }
    config.build = { ...config.build, sourcemap: false }
    return config
  },
}
export default config
