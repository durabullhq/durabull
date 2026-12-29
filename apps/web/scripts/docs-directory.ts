import { readFile } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import type { Plugin } from 'vite'

const OWN_DOCS = resolve(import.meta.dirname, '../content/documentation')

/**
 * Where the public documentation is read from. This branch describes code that is not
 * released yet. Until it is, a deployment of only the public site sets DURABULL_DOCS_DIR
 * to a folder with the released text. Remove this file and the setting after the release.
 */
export function docsDirectory(setting = process.env.DURABULL_DOCS_DIR): string {
  const directory = setting?.trim()
  if (!directory) return OWN_DOCS
  if (!isAbsolute(directory)) throw new Error('DURABULL_DOCS_DIR must be an absolute path')
  return resolve(directory)
}

/** Pages are compiled under their usual names, with the text from `directory`. */
export function docsFrom(directory: string, own = OWN_DOCS): Plugin {
  return {
    name: 'durabull-docs-directory',
    enforce: 'pre',
    async load(id) {
      const [file = ''] = id.split('?')
      if (directory === own || !file.startsWith(own + sep)) return null
      // Fails the build if the page does not exist there, rather than mixing two versions.
      return readFile(resolve(directory, relative(own, file)), 'utf8')
    },
  }
}
