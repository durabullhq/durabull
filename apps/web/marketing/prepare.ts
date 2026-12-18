import { mkdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'

const target = resolve(import.meta.dir, '../.marketing-public/api')
process.chdir(resolve(import.meta.dir, '../../docs'))
const { GET } = await import('../../docs/app/api/search/route')
const response = await GET()
if (!response.ok) throw new Error('Could not build documentation search index')
await mkdir(target, { recursive: true })
await writeFile(resolve(target, 'search'), await response.text())
