import { ArrowUpRight } from 'lucide-react'
import Markdown, { type Components, defaultUrlTransform } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import {
  absoluteNoteUrl,
  formatReleaseDate,
  prepareNotes,
  type Release,
} from '@/marketing/lib/releases'

const LINK =
  'underline decoration-[var(--v2-line-strong)] underline-offset-4 hover:decoration-current'

// The page has the h1 and each version the h2, so headings inside notes start at h3.
const COMPONENTS: Components = {
  h1: ({ children }) => <h3 className="v2-h pt-4 text-lg first:pt-0">{children}</h3>,
  h2: ({ children }) => <h3 className="v2-h pt-4 text-lg first:pt-0">{children}</h3>,
  h3: ({ children }) => <h4 className="v2-h pt-2 text-base first:pt-0">{children}</h4>,
  h4: ({ children }) => <h5 className="font-semibold">{children}</h5>,
  strong: ({ children }) => (
    <strong className="font-semibold text-[var(--v2-fg)]">{children}</strong>
  ),
  ul: ({ children }) => (
    <ul className="list-disc space-y-2 pl-5 marker:text-[var(--v2-accent)]">{children}</ul>
  ),
  ol: ({ children }) => <ol className="list-decimal space-y-2 pl-5">{children}</ol>,
  a: ({ href, children }) => (
    <a href={href} className={LINK}>
      {children}
    </a>
  ),
  code: ({ children }) => (
    <code className="rounded bg-[var(--v2-bg-2)] px-1.5 py-0.5 font-mono text-[0.9em] text-[var(--v2-fg)]">
      {children}
    </code>
  ),
  pre: ({ children }) => (
    <pre className="overflow-x-auto rounded-lg border border-[var(--v2-line)] bg-[var(--v2-bg-2)] p-4 text-[13px]">
      {children}
    </pre>
  ),
  table: ({ children }) => (
    <div className="overflow-x-auto">
      <table className="w-full text-left [&_td]:border-t [&_td]:border-[var(--v2-line)] [&_td]:py-2 [&_td]:pr-4 [&_th]:pb-2 [&_th]:pr-4">
        {children}
      </table>
    </div>
  ),
}

function ReleaseEntry({ release, latest }: { release: Release; latest: boolean }) {
  const notes = prepareNotes(release)
  return (
    <article
      id={release.tag}
      aria-labelledby={`${release.tag}-title`}
      className="grid scroll-mt-24 gap-6 border-t border-[var(--v2-line)] py-12 first:border-t-0 lg:grid-cols-[14rem_minmax(0,1fr)] lg:gap-12"
    >
      <div className="lg:sticky lg:top-28 lg:self-start">
        <h2 id={`${release.tag}-title`} className="v2-h text-2xl">
          <a href={`#${release.tag}`} className="hover:underline">
            {release.tag}
          </a>
        </h2>
        <p className="mt-2 text-sm text-[var(--v2-muted)]">
          <time dateTime={release.publishedAt}>{formatReleaseDate(release.publishedAt)}</time>
        </p>
        {latest ? (
          <p className="v2-mono mt-3 flex items-center gap-2 text-[var(--v2-muted)]">
            <span aria-hidden className="size-1.5 bg-[var(--v2-accent)]" />
            Latest
          </p>
        ) : null}
        <a
          href={release.url}
          className={`mt-4 inline-flex items-center gap-1 text-sm ${LINK}`}
          aria-label={`${release.tag} on GitHub, with downloads`}
        >
          Downloads
          <ArrowUpRight aria-hidden className="size-3.5" />
        </a>
      </div>
      <div className="min-w-0 max-w-3xl space-y-4 text-[15px] leading-relaxed text-[var(--v2-muted)] [overflow-wrap:anywhere] [&_:is(h3,h4,h5)]:text-[var(--v2-fg)]">
        {notes ? (
          <Markdown
            remarkPlugins={[remarkGfm]}
            urlTransform={(url) => defaultUrlTransform(absoluteNoteUrl(url))}
            components={COMPONENTS}
          >
            {notes}
          </Markdown>
        ) : (
          <p>This version has no notes.</p>
        )}
      </div>
    </article>
  )
}

export function ReleaseNotes({ releases }: { releases: Release[] }) {
  return releases.map((release, index) => (
    <ReleaseEntry key={release.tag} release={release} latest={index === 0} />
  ))
}
