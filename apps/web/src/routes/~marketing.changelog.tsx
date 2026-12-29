import { createFileRoute } from '@tanstack/react-router'
import { marketingHead } from '@/marketing/lib/metadata'
import { fetchReleases, type Release } from '@/marketing/lib/releases'
import { createAbsoluteMetadata } from '@/marketing/lib/seo'
import ChangelogPage from '@/marketing/pages/changelog'

// Not in the page file: a second import from there would put the page, with its Markdown library, into
// the script that every public page loads.
const metadata = createAbsoluteMetadata(
  {
    title: 'Changelog',
    description: "See what's new in Durabull — from fresh features to reliability upgrades.",
    keywords: ['Durabull changelog', 'BullMQ dashboard updates', 'product updates'],
  },
  '/changelog'
)

/** Runs when the site is built. Without an answer the page is built anyway and loads them itself. */
async function releasesForBuild(): Promise<Release[]> {
  if (!import.meta.env.SSR) return []
  try {
    return await fetchReleases({
      signal: AbortSignal.timeout(10_000),
      token: process.env.GITHUB_TOKEN,
    })
  } catch (error) {
    console.warn('Built the changelog without release notes:', error)
    return []
  }
}

function ChangelogRoute() {
  return <ChangelogPage releases={Route.useLoaderData()} />
}

export const Route = createFileRoute('/~marketing/changelog')({
  ssr: true,
  loader: releasesForBuild,
  head: () => marketingHead(metadata),
  component: ChangelogRoute,
})
