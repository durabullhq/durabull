import { MarketingLink as Link } from '@/marketing/components/link'
import { PageHeading } from '@/marketing/components/v2/page-heading'
import { SiteLayout } from '@/marketing/components/v2/site-layout'

export default function MarketingErrorPage({ reset }: { reset?: () => void }) {
  return (
    <SiteLayout>
      <title>Something Went Wrong | Durabull</title>
      <PageHeading label="Error" title="Something went wrong.">
        <p>We hit an unexpected problem loading this page.</p>
        <div className="mt-8 flex flex-wrap gap-3">
          {reset ? (
            <button
              type="button"
              onClick={reset}
              className="v2-btn inline-flex items-center gap-2 rounded-lg px-5 py-3 text-sm font-medium"
            >
              Try again
            </button>
          ) : null}
          <Link
            href="/"
            className="v2-btn-ghost inline-flex items-center gap-2 rounded-lg px-5 py-3 text-sm font-medium"
          >
            Back to home
          </Link>
        </div>
      </PageHeading>
    </SiteLayout>
  )
}
