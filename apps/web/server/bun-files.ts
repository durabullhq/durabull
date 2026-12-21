import { resolve, sep } from 'node:path'
import type { StaticFiles } from './site'

/** Serve the built files from a local directory. */
export function bunFiles(directory: string): StaticFiles {
  const root = resolve(directory)
  return {
    async get(key, request) {
      const path = resolve(root, `.${key}`)
      if (!path.startsWith(`${root}${sep}`)) return null
      const file = Bun.file(path)
      if (!(await file.exists())) return null

      const etag = `W/"${file.size}-${Math.trunc(file.lastModified)}"`
      const headers = { 'Content-Type': file.type, ETag: etag }
      const candidates = request.headers.get('If-None-Match')?.split(',') ?? []
      if (candidates.some((candidate) => [etag, '*'].includes(candidate.trim()))) {
        return new Response(null, { status: 304, headers })
      }
      return new Response(request.method === 'HEAD' ? null : file, {
        headers: { ...headers, 'Content-Length': String(file.size) },
      })
    },
  }
}
