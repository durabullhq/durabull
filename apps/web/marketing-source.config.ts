import { resolve } from 'node:path'
import { defineDocs } from 'fumadocs-mdx/config'

export const docs = defineDocs({
  dir: resolve(import.meta.dirname, './content/documentation'),
})
