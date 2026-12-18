import { MarketingLink as Link } from '@/marketing/components/link'
import { PageHeading } from '@/marketing/components/v2/page-heading'
import { SiteLayout } from '@/marketing/components/v2/site-layout'

export default function MarketingNotFoundPage() {
  return (
    <SiteLayout>
      <title>404 — Page Not Found | Durabull</title>
      <PageHeading label="404 · Not found" title="That page isn’t here.">
        <p>The link may be out of date or the address may have moved.</p>
        <div className="mt-8 flex flex-wrap gap-3">
          <Link
            href="/"
            className="v2-btn inline-flex items-center gap-2 rounded-lg px-5 py-3 text-sm font-medium"
          >
            Back to home
          </Link>
          <Link
            href="/documentation"
            className="v2-btn-ghost inline-flex items-center gap-2 rounded-lg px-5 py-3 text-sm font-medium"
          >
            Browse documentation
          </Link>
        </div>
      </PageHeading>
    </SiteLayout>
  )
}
