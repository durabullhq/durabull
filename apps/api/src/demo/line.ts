/** Lets a few pieces of work run at a time. The others wait, in the order in which they came. */
export class Line {
  private free: number
  private readonly waiting: (() => void)[] = []

  /** Work that takes longer than `patienceMs` goes on, but no longer keeps the others waiting. */
  constructor(
    places: number,
    private readonly patienceMs: number
  ) {
    this.free = places
  }

  /** Resolves when it is this one's turn, with the function that ends the turn. */
  async enter(): Promise<() => void> {
    if (this.free > 0) this.free -= 1
    else await new Promise<void>((resolve) => this.waiting.push(resolve))

    let isOver = false
    const leave = () => {
      if (isOver) return
      isOver = true
      clearTimeout(timer)
      const next = this.waiting.shift()
      if (next) next()
      else this.free += 1
    }
    const timer = setTimeout(leave, this.patienceMs)
    return leave
  }
}
