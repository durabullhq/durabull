'use client'

import { FlaskConical } from 'lucide-react'
import { useEffect, useState } from 'react'
import { DEMO_PATH } from '@/lib/demo'
import { MarketingLink as Link } from '@/marketing/components/link'
import { WEB_APP_URL } from '@/marketing/lib/config'
import { loadSiteConfig } from '@/marketing/lib/site-config'

/**
 * Opens a live demo account where the server offers them, and the demo that runs in the browser
 * everywhere else. The page is rendered at build time, so it starts out as the latter.
 */
export function TryDemo({ className }: { className?: string }) {
  const [liveDemoUrl, setLiveDemoUrl] = useState<string | null>(null)
  useEffect(() => {
    void loadSiteConfig().then((config) => setLiveDemoUrl(config?.liveDemoUrl ?? null))
  }, [])

  const label = (
    <>
      <FlaskConical className="size-4" aria-hidden />
      Try the demo
    </>
  )
  if (!liveDemoUrl) {
    return (
      <Link href={`${WEB_APP_URL}${DEMO_PATH}`} className={className}>
        {label}
      </Link>
    )
  }
  // A form and not a link: opening an account is a change, which crawlers and previews must not do.
  return (
    <form method="post" action={`${liveDemoUrl}/api/demo/start`}>
      <button type="submit" className={className}>
        {label}
      </button>
    </form>
  )
}
