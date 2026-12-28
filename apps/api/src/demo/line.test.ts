import { expect, it } from 'bun:test'
import { Line } from './line'

it('lets a few in at a time, and the others in the order in which they came', async () => {
  const line = new Line(2, 10_000)
  const entered: number[] = []
  const turns = [1, 2, 3, 4].map(async (id) => {
    const leave = await line.enter()
    entered.push(id)
    return leave
  })
  await Bun.sleep(1)
  expect(entered).toEqual([1, 2])

  const leave = await turns[0]!
  leave()
  // Leaving twice frees one place, not two.
  leave()
  await Bun.sleep(1)
  expect(entered).toEqual([1, 2, 3])
  for (const turn of [turns[1], turns[2], turns[3]]) (await turn)?.()
  expect(entered).toEqual([1, 2, 3, 4])
})

it('does not wait forever for one that never leaves', async () => {
  const line = new Line(1, 5)
  await line.enter()
  await line.enter()
})
