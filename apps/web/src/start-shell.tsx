import { HeadContent, Scripts, useMatches } from '@tanstack/react-router'
import type { ReactNode } from 'react'
import stylesheet from './styles.css?url'

declare const __DURABULL_START__: boolean | undefined
export const isStartBuild = typeof __DURABULL_START__ !== 'undefined' && __DURABULL_START__

const title = 'Durabull - BullMQ Admin Dashboard'
const description =
  'The modern, powerful dashboard for BullMQ. Monitor jobs, debug failures, and scale your background processing with confidence.'
export const dashboardHead = () => ({
  meta: [
    { charSet: 'utf-8' },
    { name: 'viewport', content: 'width=device-width, initial-scale=1.0' },
    { title },
    { name: 'description', content: description },
    { name: 'theme-color', content: '#fbfcfd', media: '(prefers-color-scheme: light)' },
    { name: 'theme-color', content: '#0a0b0d', media: '(prefers-color-scheme: dark)' },
    { property: 'og:type', content: 'website' },
    { property: 'og:site_name', content: 'Durabull' },
    { property: 'og:title', content: title },
    { property: 'og:description', content: description },
    { property: 'og:url', content: 'https://durabull.io' },
    { property: 'og:image', content: 'https://durabull.io/og-image.png' },
    { property: 'og:image:width', content: '1200' },
    { property: 'og:image:height', content: '630' },
    { name: 'twitter:card', content: 'summary_large_image' },
    { name: 'twitter:title', content: title },
    { name: 'twitter:description', content: description },
    { name: 'twitter:image', content: 'https://durabull.io/og-image.png' },
    { name: 'application-name', content: 'Durabull' },
    { name: 'apple-mobile-web-app-title', content: 'Durabull' },
    { name: 'apple-mobile-web-app-capable', content: 'yes' },
    { name: 'apple-mobile-web-app-status-bar-style', content: 'black-translucent' },
    { name: 'mobile-web-app-capable', content: 'yes' },
  ],
  links: [
    { rel: 'stylesheet', href: stylesheet },
    {
      rel: 'preload',
      href: '/fonts/Geist-Variable.woff2',
      as: 'font',
      type: 'font/woff2',
      crossOrigin: 'anonymous' as const,
    },
    {
      rel: 'preload',
      href: '/fonts/GeistMono-Variable.woff2',
      as: 'font',
      type: 'font/woff2',
      crossOrigin: 'anonymous' as const,
    },
    { rel: 'icon', href: '/favicon.ico', sizes: '32x32' },
    { rel: 'icon', href: '/favicon.svg', type: 'image/svg+xml' },
    { rel: 'icon', href: '/favicon-96x96.png', type: 'image/png', sizes: '96x96' },
    { rel: 'apple-touch-icon', href: '/apple-touch-icon.png', sizes: '180x180' },
    { rel: 'manifest', href: '/site.webmanifest' },
    { rel: 'canonical', href: 'https://durabull.io' },
  ],
})

export function StartShell({ children }: { children: ReactNode }) {
  const marketing = useMatches({
    select: (matches) => matches.some((match) => match.routeId.startsWith('/~marketing')),
  })
  return (
    <html lang="en" className={marketing ? 'dark' : undefined} suppressHydrationWarning>
      <head>
        <HeadContent />
        {!marketing && (
          <script>{`try{if(/\\belectron\\b/i.test(navigator.userAgent))document.documentElement.classList.add('electron-shell');const t=localStorage.getItem('durabull-theme')||'dark';document.documentElement.classList.add(t==='system'?(matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light'):t)}catch(e){}`}</script>
        )}
      </head>
      <body className="min-h-screen bg-background font-sans antialiased">
        <div id="root">{children}</div>
        <Scripts />
      </body>
    </html>
  )
}
