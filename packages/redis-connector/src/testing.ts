import type net from 'node:net'

export interface HeldWrites {
  /** Everything given out so far. */
  taken: Buffer[]
  /** Lets the other side take what the socket holds now. False when there is nothing. */
  take(): boolean
}

/**
 * Makes the other side of a socket take nothing until the test says so. How much a real one takes
 * depends on the system and its speed.
 */
export function holdWrites(socket: net.Socket): HeldWrites {
  let held: { data: Buffer; done: () => void } | null = null
  const taken: Buffer[] = []
  socket._write = (data: Buffer, _encoding, done) => {
    held = { data: Buffer.from(data), done: () => done() }
  }
  socket._writev = undefined
  return {
    taken,
    take() {
      if (!held) return false
      const { data, done } = held
      held = null
      taken.push(data)
      done()
      return true
    },
  }
}

/** Waits for something that has to happen, however slow the machine is. */
export async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 15_000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Never happened: ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}
