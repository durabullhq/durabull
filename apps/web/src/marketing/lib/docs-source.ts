import { loader, type MetaData } from 'fumadocs-core/source'
import type { MDXComponents } from 'mdx/types'
import type { ComponentType } from 'react'

export interface DocModule {
  default: ComponentType<{ components?: MDXComponents }>
  frontmatter: { title: string; description?: string; full?: boolean }
  toc: Array<{ title: string; url: string; depth: number }>
}

export interface RenderableDocPage {
  url: string
  data: {
    title: string
    description?: string
    toc?: Array<{ title: string; url: string; depth: number }>
    full?: boolean
    body: ComponentType<{ components?: MDXComponents }>
  }
}

// Compile MDX once for both SSR and hydration. Do not import the MDX server
// runtime into the browser: it exposes filesystem-based source-reading helpers.
const docs = import.meta.glob<DocModule>('../../../content/documentation/**/*.mdx', {
  eager: true,
  query: '?collection=docs',
})
const meta = import.meta.glob<MetaData>('../../../content/documentation/**/*.json', {
  eager: true,
  query: '?collection=docs',
  import: 'default',
})

const relative = (path: string) => path.replace('../../../content/documentation/', '')

export const docsSource = loader(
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

export function getDocumentationPage(slugs?: string[]): RenderableDocPage | undefined {
  return docsSource.getPage(slugs) as RenderableDocPage | undefined
}
