import { describe, expect, it } from 'bun:test'
import { totalmem } from 'node:os'
import { judgePressure, readMemoryLimit, smoothLag } from './pressure'

const MB = 1024 * 1024

describe('the load a demo may add', () => {
  const judge = (usedMb: number, lagMs = 0) =>
    judgePressure({ usedBytes: usedMb * MB, limitBytes: 512 * MB, lagMs })

  it('gives way to customers before the memory is used up', () => {
    expect(judge(300)).toBe('none')
    expect(judge(370)).toBe('tight')
    expect(judge(440)).toBe('critical')
  })

  it('lets nobody new in while the server is slow', () => {
    expect(judge(300, 200)).toBe('tight')
  })

  it('ends when the server can hardly keep up, whatever the reason', () => {
    expect(judge(300, 501)).toBe('critical')
    const after = (probes: number[]) => judge(300, probes.reduce(smoothLag, 0))
    expect(after([60_000])).toBe('none')
    expect(after(Array(10).fill(900))).toBe('tight')
    expect(after(Array(30).fill(900))).toBe('critical')
  })
})

describe('readMemoryLimit', () => {
  const only = (wanted: string, content: string) => (path: string) => {
    if (path !== wanted) throw new Error('ENOENT')
    return content
  }

  it('reads the limit of the container, in both versions of cgroups', () => {
    expect(readMemoryLimit(only('/sys/fs/cgroup/memory.max', `${512 * MB}\n`))).toBe(512 * MB)
    expect(
      readMemoryLimit(only('/sys/fs/cgroup/memory/memory.limit_in_bytes', `${256 * MB}\n`))
    ).toBe(256 * MB)
  })

  it('falls back to the memory of the machine', () => {
    expect(readMemoryLimit(only('/sys/fs/cgroup/memory.max', 'max\n'))).toBe(totalmem())
    expect(
      readMemoryLimit(only('/sys/fs/cgroup/memory/memory.limit_in_bytes', '9223372036854771712'))
    ).toBe(totalmem())
    expect(readMemoryLimit(only('', ''))).toBe(totalmem())
  })
})
