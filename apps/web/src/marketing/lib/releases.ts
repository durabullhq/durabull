/** Published versions and their notes, as written on GitHub. */
export const REPOSITORY_URL = 'https://github.com/durabullhq/durabull'
export const RELEASES_URL = `${REPOSITORY_URL}/releases`
const RELEASES_API = 'https://api.github.com/repos/durabullhq/durabull/releases?per_page=20'

export interface Release {
  /** The Git tag, such as `v1.50.0`. */
  tag: string
  publishedAt: string
  /** Markdown. */
  notes: string
  url: string
}

function toRelease(value: unknown): Release | null {
  if (typeof value !== 'object' || value === null) return null
  const { tag_name, published_at, body, html_url, draft, prerelease } = value as Record<
    string,
    unknown
  >
  if (draft || prerelease) return null
  if (typeof tag_name !== 'string' || typeof html_url !== 'string') return null
  if (typeof published_at !== 'string' || Number.isNaN(Date.parse(published_at))) return null
  return {
    tag: tag_name,
    publishedAt: published_at,
    notes: typeof body === 'string' ? body : '',
    url: html_url,
  }
}

/** The newest releases, newest first. Rejects when GitHub cannot be reached or refuses. */
export async function fetchReleases(options: {
  signal: AbortSignal
  /** Only for builds: many of them share an address, and GitHub limits requests per address. */
  token?: string
}): Promise<Release[]> {
  const response = await fetch(RELEASES_API, {
    signal: options.signal,
    headers: {
      Accept: 'application/vnd.github+json',
      ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
    },
  })
  if (!response.ok) throw new Error(`GitHub answered ${response.status}`)
  const body: unknown = await response.json()
  if (!Array.isArray(body)) throw new Error('GitHub answered without a list of releases')
  return body
    .map(toRelease)
    .filter((release) => release !== null)
    .sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt))
}

/**
 * GitHub links `#123` and commit hashes when it shows notes, but the API returns the plain text.
 * Release Please also starts its notes with the version, which the page already shows.
 */
export function prepareNotes({ tag, notes }: Pick<Release, 'tag' | 'notes'>): string {
  const [first = '', ...rest] = notes.replaceAll('\r\n', '\n').trimStart().split('\n')
  const repeatsVersion = /^#{1,3} /.test(first) && first.includes(tag.replace(/^v/, ''))
  return (repeatsVersion ? rest.join('\n') : [first, ...rest].join('\n'))
    .replace(/(^|[\s(,])#(\d+)\b/gm, `$1[#$2](${REPOSITORY_URL}/pull/$2)`)
    .replace(/\(([0-9a-f]{7})\)$/gm, `([$1](${REPOSITORY_URL}/commit/$1))`)
    .trim()
}

/** Relative links in notes are meant for GitHub, not for this site. */
export function absoluteNoteUrl(url: string): string {
  try {
    return new URL(url, `${REPOSITORY_URL}/`).href
  } catch {
    return RELEASES_URL
  }
}

const DATE = new Intl.DateTimeFormat('en-US', { dateStyle: 'long', timeZone: 'UTC' })

/** In UTC, so that the built page and every browser show the same day. */
export function formatReleaseDate(publishedAt: string): string {
  return DATE.format(new Date(publishedAt))
}
