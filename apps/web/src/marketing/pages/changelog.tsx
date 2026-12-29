import { ArrowRight, ArrowUpRight } from 'lucide-react'
import { useEffect, useState } from 'react'
import { MarketingLink as Link } from '@/marketing/components/link'
import { PageHeading } from '@/marketing/components/v2/page-heading'
import { ReleaseNotes } from '@/marketing/components/v2/release-notes'
import { SiteLayout } from '@/marketing/components/v2/site-layout'
import { CONTACT_EMAIL } from '@/marketing/lib/config'
import { fetchReleases, RELEASES_URL, type Release } from '@/marketing/lib/releases'

/**
 * `built` is what GitHub had when the site was built. A version is published while the build for it
 * is already running, and notes can be edited later, so the browser asks once more.
 */
function useReleases(built: Release[]) {
  const [releases, setReleases] = useState(built)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    fetchReleases({ signal: controller.signal }).then(
      (current) => {
        if (current.length > 0) setReleases(current)
        else setFailed(true)
      },
      () => {
        if (!controller.signal.aborted) setFailed(true)
      }
    )
    return () => controller.abort()
  }, [])

  return { releases, failed }
}

export default function ChangelogPage({ releases: built }: { releases: Release[] }) {
  const { releases, failed } = useReleases(built)

  return (
    <SiteLayout>
      <PageHeading label="Product Updates" title="Changelog">
        <p>See what's new in Durabull — from fresh features to reliability upgrades.</p>
        <div className="mt-8 flex flex-wrap gap-3">
          <a
            href={RELEASES_URL}
            className="v2-btn-accent inline-flex items-center gap-2 rounded-lg px-5 py-3 text-sm font-semibold"
          >
            All releases on GitHub
            <ArrowUpRight aria-hidden className="size-4" />
          </a>
          <Link
            href="/roadmap"
            className="v2-btn-ghost inline-flex items-center gap-2 rounded-lg px-5 py-3 text-sm font-semibold"
          >
            View Roadmap
            <ArrowRight aria-hidden className="size-4" />
          </Link>
        </div>
      </PageHeading>

      <section aria-label="Releases" className="mx-auto max-w-7xl px-5 py-6 sm:px-8 sm:py-10">
        {releases.length > 0 ? (
          <ReleaseNotes releases={releases} />
        ) : (
          <output className="block py-12 text-[var(--v2-muted)]">
            {failed
              ? 'The release notes could not be loaded. You can read them on GitHub.'
              : 'Loading release notes…'}
          </output>
        )}
      </section>

      <section className="border-t border-[var(--v2-line)] bg-[var(--v2-bg-2)]">
        <p className="mx-auto max-w-7xl px-5 py-10 text-sm leading-6 text-[var(--v2-muted)] sm:px-8">
          Older versions are on{' '}
          <a href={RELEASES_URL} className="underline">
            GitHub
          </a>
          . Looking for a specific update? Email us at {CONTACT_EMAIL}.
        </p>
      </section>
    </SiteLayout>
  )
}
