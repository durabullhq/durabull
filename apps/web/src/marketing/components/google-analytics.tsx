import { useEffect } from 'react'

declare global {
  interface Window {
    dataLayer?: unknown[]
    gtag?: (...args: unknown[]) => void
  }
}

export function MarketingGoogleAnalytics() {
  const gaId = process.env.NEXT_PUBLIC_GA_MEASUREMENT_ID?.trim()
  const enabled = process.env.NODE_ENV === 'production' && Boolean(gaId)

  useEffect(() => {
    if (!enabled || !gaId) return
    if (document.getElementById('durabull-google-analytics')) return

    const script = document.createElement('script')
    script.id = 'durabull-google-analytics'
    script.async = true
    script.src = `https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(gaId)}`
    document.head.append(script)

    window.dataLayer ??= []
    window.gtag = (...args: unknown[]) => {
      window.dataLayer?.push(args)
    }
    window.gtag('js', new Date())
    window.gtag('config', gaId)
  }, [enabled, gaId])

  return null
}
