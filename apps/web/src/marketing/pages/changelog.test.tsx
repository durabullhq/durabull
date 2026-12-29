import { render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  absoluteNoteUrl,
  fetchReleases,
  prepareNotes,
  type Release,
} from '@/marketing/lib/releases'
import ChangelogPage from './changelog'

const REPO = 'https://github.com/durabullhq/durabull'

function release(tag: string, notes = 'Notes', publishedAt = '2026-10-20T23:30:00Z'): Release {
  return { tag, notes, publishedAt, url: `${REPO}/releases/tag/${tag}` }
}

function fromGitHub({ tag, notes, publishedAt, url }: Release, extra = {}) {
  return { tag_name: tag, body: notes, published_at: publishedAt, html_url: url, ...extra }
}

function answer(body: unknown, status = 200) {
  const request = vi.fn(async (_url: string, _init?: RequestInit) =>
    Response.json(body, { status })
  )
  vi.stubGlobal('fetch', request)
  return request
}

afterEach(() => vi.unstubAllGlobals())

describe('prepareNotes', () => {
  const prepare = (notes: string) => prepareNotes({ tag: 'v1.51.0', notes })

  it('links pull requests and commits written as plain text', () => {
    expect(prepare('* feat: a thing (#220) (1a960e2)')).toBe(
      `* feat: a thing ([#220](${REPO}/pull/220)) ([1a960e2](${REPO}/commit/1a960e2))`
    )
  })

  it('leaves links, anchors and headings as they are', () => {
    const notes = `### Fixes\n\n* x ([#216](${REPO}/issues/216)) https://example.com/a#12`
    expect(prepare(notes)).toBe(notes)
  })

  it('drops a first heading that repeats the version, and only that', () => {
    expect(prepare('## [1.51.0](https://x.test) (2027-01-04)\r\n\r\n### Features')).toBe(
      '### Features'
    )
    expect(prepare('## Highlights\n\nNew in 1.51.0')).toBe('## Highlights\n\nNew in 1.51.0')
  })
})

it('points relative links in notes to GitHub', () => {
  expect(absoluteNoteUrl('/durabullhq/durabull/issues')).toBe(`${REPO}/issues`)
  expect(absoluteNoteUrl('https://durabull.io/docs')).toBe('https://durabull.io/docs')
})

describe('fetchReleases', () => {
  const signal = new AbortController().signal

  it('leaves out drafts, pre-releases and malformed entries, newest first', async () => {
    answer([
      fromGitHub(release('v1.0.0', '', '2026-01-01T00:00:00Z')),
      fromGitHub(release('v1.2.0', '', '2026-03-01T00:00:00Z')),
      fromGitHub(release('v1.3.0'), { draft: true }),
      fromGitHub(release('v1.4.0-beta'), { prerelease: true }),
      { tag_name: 'v9' },
      null,
    ])
    expect((await fetchReleases({ signal })).map(({ tag }) => tag)).toEqual(['v1.2.0', 'v1.0.0'])
  })

  it('sends a token only when it is given one', async () => {
    const request = answer([])
    await fetchReleases({ signal })
    await fetchReleases({ signal, token: 'example' })
    const headers = request.mock.calls.map(([, init]) => new Headers(init?.headers))
    expect(headers.map((sent) => sent.get('Authorization'))).toEqual([null, 'Bearer example'])
  })

  it('rejects when GitHub refuses', async () => {
    answer({ message: 'rate limit' }, 403)
    await expect(fetchReleases({ signal })).rejects.toThrow('403')
  })
})

describe('ChangelogPage', () => {
  it('replaces the built notes with newer ones from GitHub', async () => {
    answer([fromGitHub(release('v1.51.0')), fromGitHub(release('v1.50.0', 'Edited'))])
    render(<ChangelogPage releases={[release('v1.50.0', 'As built')]} />)
    expect(screen.getByText('As built')).toBeInTheDocument()

    const newest = await screen.findByRole('article', { name: 'v1.51.0' })
    expect(within(newest).getByText('Latest')).toBeInTheDocument()
    expect(screen.getByText('Edited')).toBeInTheDocument()
    expect(screen.getAllByText('Latest')).toHaveLength(1)
  })

  it('keeps the built notes when GitHub cannot be reached', async () => {
    const request = answer({}, 403)
    render(<ChangelogPage releases={[release('v1.50.0', 'As built')]} />)
    await waitFor(() => expect(request).toHaveBeenCalled())
    await new Promise((resolve) => setTimeout(resolve))
    expect(screen.getByText('As built')).toBeInTheDocument()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it('says so when there are no notes at all', async () => {
    answer({}, 500)
    render(<ChangelogPage releases={[]} />)
    expect(screen.getByRole('status')).toHaveTextContent('Loading release notes')
    expect(await screen.findByText(/could not be loaded/)).toBeInTheDocument()
  })

  it('renders markdown without running HTML or scripts from it', () => {
    answer([], 500)
    const notes = '## Fixes\n\n- **Bold** <img src=x onerror=alert(1)> [bad](javascript:alert(1))'
    const { container } = render(<ChangelogPage releases={[release('v1.50.0', notes)]} />)
    expect(screen.getByRole('heading', { level: 3, name: 'Fixes' })).toBeInTheDocument()
    expect(container.querySelector('article img')).toBeNull()
    expect(container.querySelector('a[href^="javascript"]')).toBeNull()
  })

  it('shows the day in UTC', () => {
    answer([], 500)
    render(<ChangelogPage releases={[release('v1.50.0')]} />)
    expect(screen.getByText('October 20, 2026')).toBeInTheDocument()
  })
})
