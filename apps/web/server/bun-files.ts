import { resolve, sep } from 'node:path'
import type { StaticFiles } from './site'

const BROTLI = /(?:^|,)\s*br\s*(?:;\s*q=(?!0(?:\.0*)?\s*(?:,|$))[\d.]+\s*)?(?=,|$)/i

/**
 * Serve the built files from a local directory. A file with a compressed copy next to it, named
 * `<file>.br`, is sent as that copy to everyone who accepts it: less traffic, and no work per
 * request. Ranges always refer to the original.
 */
export function bunFiles(directory: string): StaticFiles {
  const root = resolve(directory)
  return {
    async get(key, request) {
      const path = resolve(root, `.${key}`)
      if (!path.startsWith(`${root}${sep}`)) return null
      const file = Bun.file(path)
      if (!(await file.exists())) return null

      const copy = Bun.file(`${path}.br`)
      const compressible = await copy.exists()
      const compressed =
        compressible &&
        !request.headers.has('Range') &&
        BROTLI.test(request.headers.get('Accept-Encoding') ?? '')
      const body = compressed ? copy : file

      const etag = `W/"${file.size}-${Math.trunc(file.lastModified)}${compressed ? '-br' : ''}"`
      const headers = {
        'Content-Type': file.type,
        ETag: etag,
        ...(compressible ? { Vary: 'Accept-Encoding' } : {}),
        ...(compressed ? { 'Content-Encoding': 'br' } : {}),
      }
      const candidates = request.headers.get('If-None-Match')?.split(',') ?? []
      if (candidates.some((candidate) => [etag, '*'].includes(candidate.trim()))) {
        return new Response(null, { status: 304, headers })
      }
      return new Response(request.method === 'HEAD' ? null : body, {
        headers: { ...headers, 'Content-Length': String(body.size) },
      })
    },
  }
}
