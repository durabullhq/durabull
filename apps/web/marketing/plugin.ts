import { cp, mkdir, readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { Plugin } from 'vite'

// Share the existing editorial source while Next remains available for rollback.
// This adapter is build-time only; the deployed app has no Next server.
export function marketingPlugin(): Plugin {
  const web = resolve(import.meta.dirname, '..')
  const docs = resolve(web, '../docs')
  const virtual = '\0virtual:durabull-marketing'
  return {
    name: 'durabull-marketing',
    enforce: 'pre',
    async resolveId(id, importer) {
      if (id === 'virtual:durabull-marketing') return virtual
      // Load the documentation utilities once, before our responsive utilities.
      // An eager layout import would otherwise put a second `.hidden` rule last.
      if (id === 'fumadocs-ui/style.css' && importer?.endsWith('/documentation/layout.tsx'))
        return '\0durabull-docs-style'
      if (id.startsWith('@/') && importer?.startsWith(docs + '/')) {
        return this.resolve(resolve(docs, 'src', id.slice(2)), importer, { skipSelf: true })
      }
      if (id === 'next/link') return join(web, 'marketing/link.tsx')
      if (id === 'next/image') return join(web, 'marketing/image.tsx')
      if (id === 'next/navigation') return join(web, 'marketing/navigation.ts')
      if (id === '@next/third-parties/google') return join(web, 'marketing/google.tsx')
      if (id === 'fumadocs-ui/provider/next') return join(web, 'marketing/docs-provider.tsx')
      if (importer?.startsWith(docs) && id.endsWith('/source')) {
        const target = resolve(importer.split('?')[0]!, '..', id)
        if (target === join(docs, 'source')) return join(web, 'marketing/source.ts')
      }
    },
    async load(id) {
      if (id === '\0durabull-docs-style') return ''
      if (id !== virtual) return
      const pages: string[] = []
      async function walk(dir: string) {
        for (const entry of await readdir(dir, { withFileTypes: true })) {
          const filename = join(dir, entry.name)
          if (entry.isDirectory()) await walk(filename)
          else if (entry.name === 'page.tsx' && !filename.includes('[')) pages.push(filename)
        }
      }
      await walk(join(docs, 'app'))
      const imports = pages.map(
        (filename, i) => `import * as p${i} from ${JSON.stringify(filename)};`
      )
      const entries = pages.map((filename, i) => {
        const path =
          '/' +
          filename
            .slice(join(docs, 'app').length + 1, -'/page.tsx'.length)
            .split('/')
            .filter((x) => !x.startsWith('('))
            .join('/')
        return `${JSON.stringify(path)}: {component:p${i}.default,metadata:p${i}.metadata}`
      })
      return `${imports.join('\n')}
import {createElement as h} from 'react';
import {notFound} from '@tanstack/react-router';
import {VsPage} from ${JSON.stringify(join(docs, 'src/components/compare/vs-page.tsx'))};
import {AlternativesPage} from ${JSON.stringify(join(docs, 'src/components/compare/alternatives-page.tsx'))};
import {ArticlePage} from ${JSON.stringify(join(docs, 'src/components/compare/article-page.tsx'))};
import {getCompetitor} from ${JSON.stringify(join(docs, 'src/lib/compare/catalog.ts'))};
import {getArticle} from ${JSON.stringify(join(docs, 'src/lib/compare/articles.ts'))};
import * as compare from ${JSON.stringify(join(docs, 'app/compare/[slug]/page.tsx'))};
import * as alternatives from ${JSON.stringify(join(docs, 'app/alternatives/[slug]/page.tsx'))};
import * as blog from ${JSON.stringify(join(docs, 'app/blog/[slug]/page.tsx'))};
import DocumentationLayout from ${JSON.stringify(join(docs, 'app/documentation/layout.tsx'))};
import {source} from ${JSON.stringify(join(web, 'marketing/source.ts'))};
import mdxComponents from 'fumadocs-ui/mdx';
import {DocsBody,DocsDescription,DocsPage,DocsTitle} from 'fumadocs-ui/page';
export const pages={${entries.join(',')}};
export { PostHogProvider } from ${JSON.stringify(join(docs, 'src/components/posthog-provider.tsx'))};
export { MarketingGoogleAnalytics } from ${JSON.stringify(join(docs, 'src/components/google-analytics.tsx'))};
function lookup(path){
  if(pages[path])return {kind:'static',page:pages[path]};
  const parts=path.split('/').filter(Boolean),slug=parts[1];
  if(parts[0]==='documentation'){const page=source.getPage(parts.slice(1));return page?{kind:'docs',page}:null}
  if(parts.length!==2)return null;
  if(parts[0]==='blog'){const value=getArticle(slug);return value?{kind:'blog',value,slug}:null}
  if(parts[0]==='compare'||parts[0]==='alternatives'){const value=getCompetitor(slug);return value&&(parts[0]!=='alternatives'||value.alternativesPage)?{kind:parts[0],value,slug}:null}
  return null
}
export async function getMarketingMetadata(path){
  const found=lookup(path);if(!found)return undefined;
  if(found.kind==='static')return found.page.metadata;
  if(found.kind==='docs')return {title:found.page.data.title+' | Durabull Documentation',description:found.page.data.description,alternates:{canonical:found.page.url}};
  return ({compare,alternatives,blog}[found.kind]).generateMetadata({params:Promise.resolve({slug:found.slug})})
}
export function MarketingPage({path}){
  const found=lookup(path);if(!found)throw notFound();
  if(found.kind==='static')return h(found.page.component);
  if(found.kind==='docs'){const p=found.page;return h(DocumentationLayout,null,h(DocsPage,{toc:p.data.toc,full:p.data.full},h(DocsTitle,null,p.data.title),h(DocsDescription,null,p.data.description),h(DocsBody,null,h(p.data.body,{components:mdxComponents}))))}
  if(found.kind==='blog')return h(ArticlePage,{article:found.value});
  return h(found.kind==='compare'?VsPage:AlternativesPage,{competitor:found.value})
}`
    },
    async closeBundle() {
      const target = join(web, 'dist-start/marketing-public')
      await mkdir(target, { recursive: true })
      await cp(join(docs, 'public'), target, { recursive: true })
      await cp(join(web, 'public/fonts'), join(target, 'fonts'), { recursive: true })
      await cp(join(docs, 'out/ui'), join(target, 'ui'), { recursive: true })
      await cp(join(web, '.marketing-public'), target, { recursive: true })
    },
  }
}
