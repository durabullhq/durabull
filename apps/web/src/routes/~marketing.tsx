import { createFileRoute, Outlet } from '@tanstack/react-router'
import { MarketingGoogleAnalytics } from '@/marketing/components/google-analytics'
import { PostHogProvider } from '@/marketing/components/posthog-provider'
import MarketingErrorPage from '@/marketing/pages/error'
import MarketingNotFoundPage from '@/marketing/pages/not-found'
import fonts from '@/marketing/styles/fonts.css?url'
import styles from '@/marketing/styles/marketing.css?url'

function MarketingLayoutRoute() {
  return (
    <PostHogProvider>
      <MarketingGoogleAnalytics />
      <Outlet />
    </PostHogProvider>
  )
}

export const Route = createFileRoute('/~marketing')({
  ssr: true,
  head: () => ({
    meta: [
      { charSet: 'utf-8' },
      { name: 'viewport', content: 'width=device-width, initial-scale=1.0' },
      { property: 'og:locale', content: 'en_US' },
      { name: 'twitter:creator', content: '@durabullhq' },
    ],
    links: [
      { rel: 'stylesheet', href: styles },
      { rel: 'stylesheet', href: fonts },
      { rel: 'icon', href: '/favicon.ico', sizes: '32x32' },
      { rel: 'icon', href: '/favicon.svg', type: 'image/svg+xml' },
      { rel: 'icon', href: '/favicon-96x96.png', type: 'image/png', sizes: '96x96' },
      { rel: 'apple-touch-icon', href: '/apple-touch-icon.png', sizes: '180x180' },
      { rel: 'manifest', href: '/site.webmanifest' },
    ],
  }),
  notFoundComponent: MarketingNotFoundPage,
  errorComponent: MarketingErrorPage,
  component: MarketingLayoutRoute,
})
