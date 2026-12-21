import type { StaticFiles } from '../../../apps/web/server/site'

/** Serve the files uploaded with the Worker (see `assets` in wrangler.jsonc). */
export function workerFiles(assets: Fetcher): StaticFiles {
  return {
    async get(key, request) {
      const headers = new Headers()
      const validator = request.headers.get('If-None-Match')
      if (validator) headers.set('If-None-Match', validator)
      const response = await assets.fetch(
        new Request(`https://assets.local${key.split('/').map(encodeURIComponent).join('/')}`, {
          method: request.method,
          headers,
        })
      )
      if (response.status === 200 || response.status === 304) return response
      await response.body?.cancel()
      return null
    },
  }
}
