import { loader, type MetaData } from 'fumadocs-core/source'
import type { MDXComponents } from 'mdx/types'
import type { ComponentType } from 'react'

interface DocModule {
  default: ComponentType<{ components?: MDXComponents }>
  frontmatter: { title: string; description?: string; full?: boolean }
  toc: Array<{ title: string; url: string; depth: number }>
}
// Compile shared MDX once for both SSR and hydration. Do not import the MDX server
// runtime into the browser: it also exposes filesystem-based source-reading helpers.
const docs = import.meta.glob<DocModule>('../../docs/content/documentation/**/*.mdx', {
  eager: true,
  query: '?collection=docs',
})
const meta = import.meta.glob<MetaData>('../../docs/content/documentation/**/*.json', {
  eager: true,
  query: '?collection=docs',
  import: 'default',
})
const relative = (path: string) => path.replace('../../docs/content/documentation/', '')
export const source = loader(
  {
    files: [
      ...Object.entries(docs).map(([path, module]) => ({
        type: 'page' as const,
        path: relative(path),
        data: { ...module.frontmatter, body: module.default, toc: module.toc },
      })),
      ...Object.entries(meta).map(([path, data]) => ({
        type: 'meta' as const,
        path: relative(path),
        data,
      })),
    ],
  },
  { baseUrl: '/documentation' }
)
