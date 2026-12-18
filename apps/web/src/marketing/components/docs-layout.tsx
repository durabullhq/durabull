import { useLocation } from '@tanstack/react-router'
import { FrameworkProvider } from 'fumadocs-core/framework'
import { DocsLayout } from 'fumadocs-ui/layouts/docs'
import { RootProvider } from 'fumadocs-ui/provider/base'
import type { ReactNode } from 'react'
import { WEB_APP_URL } from '@/marketing/lib/config'
import { docsSource } from '@/marketing/lib/docs-source'
import '@/marketing/styles/docs-overrides.css'

const fumadocsFramework = {
  usePathname: () => useLocation().pathname.replace(/^\/~marketing/, '') || '/',
  useParams: () => ({}),
  useRouter: () => ({
    push: (url: string) => window.location.assign(url),
    refresh: () => window.location.reload(),
  }),
}

/** Share documentation navigation and browser-side index search across pages. */
export function DocumentationLayout({ children }: { children: ReactNode }) {
  const webAppUrl = WEB_APP_URL.replace(/\/$/, '')

  return (
    <FrameworkProvider {...fumadocsFramework}>
      <RootProvider
        search={{
          enabled: true,
          options: {
            type: 'static',
            api: '/api/search',
          },
        }}
      >
        <DocsLayout
          tree={docsSource.pageTree}
          nav={{
            title: 'Durabull Documentation',
            url: '/documentation/',
          }}
          themeSwitch={{
            enabled: false,
          }}
          links={[
            { text: 'Website', url: '/' },
            {
              type: 'button',
              text: 'Log In',
              url: `${webAppUrl}/login`,
              secondary: true,
              external: true,
              on: 'nav',
            },
            {
              type: 'button',
              text: 'Sign Up',
              url: `${webAppUrl}/signup`,
              external: true,
              on: 'nav',
            },
          ]}
        >
          {children}
        </DocsLayout>
      </RootProvider>
    </FrameworkProvider>
  )
}
