'use client'

import { FlaskConical } from 'lucide-react'
import { type FormEvent, useEffect, useRef, useState } from 'react'
import { DEMO_PATH } from '@/lib/demo'
import { MarketingLink as Link } from '@/marketing/components/link'
import { WEB_APP_URL } from '@/marketing/lib/config'
import { loadSiteConfig } from '@/marketing/lib/site-config'

const DOUBLE_CLICK_MS = 3_000

const label = (
  <>
    <FlaskConical className="size-4" aria-hidden />
    Try the demo
  </>
)

/**
 * Opens a live demo account where the server offers them, and the demo that runs in the browser
 * everywhere else. The page is rendered at build time, so it starts out as the latter.
 */
export function TryDemo({ className }: { className?: string }) {
  const [liveDemoUrl, setLiveDemoUrl] = useState<string | null>(null)
  useEffect(() => {
    void loadSiteConfig().then((config) => setLiveDemoUrl(config?.liveDemoUrl ?? null))
  }, [])

  // The second click of two would open a second account, and nobody would ever use the first.
  const submittedAt = useRef(Number.NEGATIVE_INFINITY)
  const submitOnce = (event: FormEvent) => {
    if (event.timeStamp - submittedAt.current < DOUBLE_CLICK_MS) event.preventDefault()
    else submittedAt.current = event.timeStamp
  }

  if (!liveDemoUrl) {
    return (
      <Link href={`${WEB_APP_URL}${DEMO_PATH}`} className={className}>
        {label}
      </Link>
    )
  }
  // A form and not a link: opening an account is a change, which crawlers and previews must not do.
  return (
    <form method="post" action={`${liveDemoUrl}/api/demo/start`} onSubmit={submitOnce}>
      <button type="submit" className={className}>
        {label}
      </button>
    </form>
  )
}
