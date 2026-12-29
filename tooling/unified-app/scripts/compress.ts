/**
 * Puts a compressed copy next to every text file of a directory, for `apps/web/server/bun-files.ts`.
 *
 *   bun scripts/compress.ts <directory>
 */
import { availableParallelism } from 'node:os'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import { brotliCompress, constants } from 'node:zlib'

const compress = promisify(brotliCompress)
const directory = process.argv[2]
if (!directory) throw new Error('Usage: bun scripts/compress.ts <directory>')

// The search index has no extension.
const TEXT = /\.(html|js|css|json|svg|txt|xml|webmanifest)$|\/api\/search$/
const files = await Array.fromAsync(new Bun.Glob('**/*').scan({ cwd: directory, onlyFiles: true }))
const paths = files.filter((path) => TEXT.test(path))
if (paths.length === 0) throw new Error(`Found nothing to compress in ${directory}`)
let before = 0
let after = 0
let copies = 0

async function worker() {
  for (let path = paths.pop(); path; path = paths.pop()) {
    const file = resolve(directory as string, path)
    const original = await Bun.file(file).bytes()
    const copy = await compress(original, {
      params: { [constants.BROTLI_PARAM_SIZE_HINT]: original.byteLength },
    })
    before += original.byteLength
    // Not worth a second file, and a header, for a handful of bytes.
    if (copy.byteLength > original.byteLength * 0.9) {
      after += original.byteLength
      continue
    }
    after += copy.byteLength
    copies += 1
    await Bun.write(`${file}.br`, copy)
  }
}
await Promise.all(Array.from({ length: availableParallelism() }, worker))
const megabytes = (bytes: number) => (bytes / 1e6).toFixed(1)
console.log(`Compressed ${copies} files: ${megabytes(before)} MB to ${megabytes(after)} MB`)
