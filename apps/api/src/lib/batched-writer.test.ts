import { describe, expect, it } from 'bun:test'
import { drainBackgroundTasks } from './background-tasks'
import { BatchedWriter, type BatchedWriterOptions } from './batched-writer'

const refused = (code: string) =>
  Object.assign(new Error('Failed query'), { cause: Object.assign(new Error('pg'), { code }) })

function writerWith(options: Partial<BatchedWriterOptions<number>>) {
  const written: number[][] = []
  const failed: number[] = []
  const writer = new BatchedWriter<number>({
    write: async (items) => {
      written.push(items)
    },
    onFailed: (item) => failed.push(item),
    writers: 1,
    batchSize: 10,
    places: 40,
    placesPerOwner: 20,
    ordinaryPlaces: 24,
    ordinaryPlacesPerOwner: 12,
    ...options,
  })
  return { writer, written, failed }
}
const accepted = (writer: BatchedWriter<number>, owner: string, ordinary: boolean, count = 100) =>
  Array.from({ length: count }, (_, i) => writer.add(i, owner, ordinary)).filter(Boolean).length

describe('BatchedWriter', () => {
  it('keeps places for other owners and for important items, and frees them again', async () => {
    const { writer } = writerWith({})
    expect(accepted(writer, 'a', true)).toBe(12)
    expect(accepted(writer, 'a', false)).toBe(8)
    expect(accepted(writer, 'b', true)).toBe(12)
    expect(accepted(writer, 'c', true)).toBe(0)
    expect(accepted(writer, 'c', false)).toBe(8)
    expect(writer.size).toBe(40)
    await drainBackgroundTasks()
    expect(writer.size).toBe(0)
    expect(accepted(writer, 'a', true)).toBe(12)
    await drainBackgroundTasks()
  })

  it('writes what waits together, in order', async () => {
    const { writer, written } = writerWith({})
    accepted(writer, 'a', false, 15)
    await drainBackgroundTasks()
    expect(written.map((items) => items.length)).toEqual([10, 5])
    expect(written.flat()).toEqual(Array.from({ length: 15 }, (_, i) => i))
  })

  it('drops all entries of a deleted organization at once', async () => {
    let calls = 0
    const { writer, failed } = writerWith({
      batchSize: 40,
      write: async (items) => {
        calls++
        if (items.some((item) => item >= 100)) throw refused('23503')
      },
    })
    for (let i = 0; i < 20; i++) writer.add(100 + i, 'gone', false)
    for (let i = 0; i < 20; i++) writer.add(i, i % 2 ? 'a' : 'b', false)
    await drainBackgroundTasks()
    expect(failed).toHaveLength(20)
    expect(calls).toBeLessThanOrEqual(5)
  })

  it('leaves out only the item the database refuses, without waiting', async () => {
    const written: number[] = []
    const { writer, failed } = writerWith({
      write: async (items) => {
        if (items.includes(3)) throw refused('22021')
        written.push(...items)
      },
    })
    const started = Date.now()
    accepted(writer, 'a', false, 10)
    await drainBackgroundTasks()
    expect(written.sort()).toEqual([0, 1, 2, 4, 5, 6, 7, 8, 9])
    expect(failed).toEqual([3])
    expect(Date.now() - started).toBeLessThan(500)
  })

  it('tries once more after an outage, then gives up and goes on', async () => {
    let calls = 0
    const { writer, failed } = writerWith({
      write: async () => {
        if (++calls <= 2) throw refused('57P01')
      },
    })
    accepted(writer, 'a', false, 15)
    await drainBackgroundTasks()
    expect(calls).toBe(3)
    expect(failed).toHaveLength(10)
    expect(writer.size).toBe(0)
  })
})
