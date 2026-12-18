import { useEffect } from 'react'
export function GoogleAnalytics({ gaId }: { gaId: string }) {
  useEffect(() => {
    if (document.getElementById('durabull-google-analytics')) return
    const script = document.createElement('script')
    script.id = 'durabull-google-analytics'
    script.async = true
    script.src = `https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(gaId)}`
    document.head.append(script)
    const target = window as typeof window & {
      dataLayer?: unknown[]
      gtag?: (...args: unknown[]) => void
    }
    target.dataLayer ??= []
    target.gtag = function () {
      target.dataLayer!.push(arguments)
    }
    target.gtag('js', new Date())
    target.gtag('config', gaId)
  }, [gaId])
  return null
}
