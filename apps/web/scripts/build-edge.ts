/**
 * Assemble `dist-edge/public`, the static files that Cloudflare serves (layout
 * in server/site.ts). Marketing pages and documentation are rendered here, once
 * per build, so serving them needs neither a server nor a database.
 *
 * Expects `dist` (vite build) and `dist-start` (vite build --config vite.start.config.ts).
 */
import { cp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

const web = resolve(import.meta.dirname, '..')
const output = resolve(web, 'dist-edge/public')
/** Routes are chosen by hostname; the canonical one always selects the public site. */
const RENDER_ORIGIN = 'https://durabull.io'
const CONCURRENCY = 8

process.env.NODE_ENV = 'production'
delete process.env.DURABULL_MARKETING_HOSTS

const exists = (path: string) =>
  stat(path).then(
    (entry) => entry.isFile(),
    () => false
  )

/** Both bundles are content-hashed, so equal names must mean equal bytes. */
async function mergeAssets(from: string, to: string) {
  await mkdir(to, { recursive: true })
  for (const entry of await readdir(from, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const source = join(entry.parentPath, entry.name)
    const target = join(to, source.slice(from.length))
    if (await exists(target)) {
      if (!(await readFile(source)).equals(await readFile(target))) {
        throw new Error(`Two different bundles are both named ${entry.name}`)
      }
      continue
    }
    await mkdir(dirname(target), { recursive: true })
    await cp(source, target)
  }
}

await rm(resolve(web, 'dist-edge'), { recursive: true, force: true })
await mkdir(output, { recursive: true })
await Promise.all([
  cp(resolve(web, 'dist'), join(output, 'app'), {
    recursive: true,
    filter: (source) => source !== resolve(web, 'dist/assets'),
  }),
  cp(resolve(web, 'dist-start/marketing-public'), join(output, 'site'), { recursive: true }),
])
await mergeAssets(resolve(web, 'dist/assets'), join(output, 'assets'))
await mergeAssets(resolve(web, 'dist-start/client/assets'), join(output, 'assets'))

const { default: start } = (await import(resolve(web, 'dist-start/server/server.js'))) as {
  default: { fetch: (request: Request) => Promise<Response> }
}
const render = (path: string) => start.fetch(new Request(new URL(path, RENDER_ORIGIN)))

const sitemap = await readFile(join(output, 'site/sitemap.xml'), 'utf8')
const queue = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map(
  ([, location = '']) => new URL(location).pathname
)
const listed = new Set(queue)
const seen = new Set(queue)
/** Page or missing target -> a page that links to it. */
const linkedFrom = new Map<string, string>()
const missing: string[] = []
let rendered = 0

async function renderPage(path: string) {
  const response = await render(path)
  if (response.status === 404 && !listed.has(path)) {
    missing.push(path)
    return
  }
  if (response.status !== 200) throw new Error(`${path} rendered with status ${response.status}`)
  const html = await response.text()
  if (!html.trimEnd().endsWith('</html>')) throw new Error(`${path} rendered an incomplete page`)

  const target = join(output, 'site', path, 'index.html')
  await mkdir(dirname(target), { recursive: true })
  await writeFile(target, html)
  rendered += 1

  // Follow links, so pages that are not in the sitemap are published as well.
  for (const [, href = ''] of html.matchAll(/<a\b[^>]*?\shref="([^"]+)"/g)) {
    if (!href.startsWith('/') || href.startsWith('//')) continue
    let next = decodeURIComponent(new URL(href, RENDER_ORIGIN).pathname)
    if (next.startsWith('/ui/') || (await exists(join(output, 'site', next)))) continue
    if (!next.endsWith('/')) next += '/'
    if (seen.has(next)) continue
    seen.add(next)
    linkedFrom.set(next, path)
    queue.push(next)
  }
}

let active = 0
await new Promise<void>((done, fail) => {
  const pump = () => {
    if (active === 0 && queue.length === 0) return done()
    while (active < CONCURRENCY && queue.length > 0) {
      const path = queue.shift() as string
      active += 1
      renderPage(path).then(() => {
        active -= 1
        pump()
      }, fail)
    }
  }
  pump()
})

if (missing.length > 0) {
  const details = missing.map((path) => `  ${path} (linked from ${linkedFrom.get(path)})`)
  throw new Error(`Links to pages that do not exist:\n${details.join('\n')}`)
}

const notFound = await render('/this-page-does-not-exist/')
if (notFound.status !== 404) throw new Error(`Unknown pages must be 404, got ${notFound.status}`)
await writeFile(join(output, 'site/404.html'), await notFound.text())

// `/assets/*` bypasses the Worker, so its headers have to be declared here.
await writeFile(
  join(output, '_headers'),
  [
    '/assets/*',
    '  Cache-Control: public, max-age=31536000, immutable',
    '  X-Content-Type-Options: nosniff',
    '',
  ].join('\n')
)

const unlisted = [...linkedFrom.keys()].filter((path) => !missing.includes(path))
console.log(
  `Rendered ${rendered} pages` +
    (unlisted.length > 0 ? ` (not in the sitemap: ${unlisted.join(', ')})` : '')
)
// The server bundle keeps timers alive that have no purpose once rendering is done.
process.exit(0)
