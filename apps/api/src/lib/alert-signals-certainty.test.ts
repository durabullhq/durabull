/**
 * Random queues against the rules in alert-signals.ts, like alert-certainty.test.ts for the others.
 * What was true at every poll is known. A rule may be undecided, but what it calls certain must
 * be true, and it must not stay undecided for no reason.
 */
import { describe, expect, it } from 'bun:test'
import type { AlertRule } from '@durabull/dal'
import { type CursorState, evaluateRule, planHistory, type QueueSnapshot } from './alert-evaluator'
import { advanceHistory, MINUTE_MS, restoreHistory, serializeHistory } from './alert-history'
import { createWorkerNames, readQueueSignals, type SignalQueue } from './alert-signal-sample'
import { type Announcement, compactSignals, planAnnouncement } from './alert-signals'

const START = Date.parse('2026-03-02T08:00:00.000Z')
const RUNS = Number(process.env.ALERT_CERTAINTY_RUNS ?? 400)
const FIRST = Number(process.env.ALERT_CERTAINTY_FIRST ?? 1)
const NAME = `bull:${Buffer.from('orders').toString('base64')}`
const SAMPLE = 500

function random(seed: number) {
  let state = seed * 2654435761
  const next = () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const int = (from: number, to: number) => from + Math.floor(next() * (to - from + 1))
  return {
    int,
    chance: (p: number) => next() < p,
    pick: <T>(items: readonly T[]) => items[int(0, items.length - 1)] as T,
  }
}

interface Schedule {
  id: string
  dueAt: number
  ended?: boolean
}

/** What was true when a poll read the queue. */
interface Seen {
  at: number
  waiting: number
  paused: boolean
  workers: number
  late: string[]
  /** The poll could not count the workers. */
  listFailed: boolean
}

async function run(seed: number) {
  const { int, chance, pick } = random(seed)
  const rule = (type: AlertRule['type'], config: Record<string, unknown>) =>
    ({ id: type, type, config, cooldownMinutes: 5 }) as unknown as AlertRule
  const minWorkers = pick([1, 1, 2, 5])
  const onlyWhenWaiting = chance(0.6)
  const missingMinutes = pick([1, 5, 15])
  const minWaiting = pick([1, 10, 50])
  const backlogMinutes = pick([1, 5, 15])
  const graceMinutes = pick([1, 5, 15])
  const rules = [
    rule('workers_missing', { minWorkers, missingMinutes, onlyWhenWaiting }),
    rule('backlog', { minWaiting, backlogMinutes }),
    rule('schedule_missed', { graceMinutes }),
  ].filter((_, index) => index === seed % 3 || chance(0.5))
  const plan = planHistory(rules)
  if (!plan.signals) throw new Error('No plan')

  // Workers without a name are only visible by what they do.
  const hidden = chance(0.25)
  const failures = chance(0.4)
  const gaps = chance(0.3)
  const interval = pick([5, 20, 60, 60, 60, 180]) * 1_000
  const maxGap = Math.max(5 * MINUTE_MS, 2.5 * interval)
  let schedules: Schedule[] = []
  const crowded = chance(0.4)
  const world = { waiting: 0, paused: false, workers: 1, completed: 0, added: 5 }
  let now = START
  let created = 0
  const change = () => {
    if (chance(0.2)) {
      const waiting = pick([0, 0, 1, 9, 10, 49, 50, 200])
      world.added += Math.max(0, waiting - world.waiting)
      world.waiting = waiting
    }
    if (chance(0.12)) world.workers = pick([0, 0, 0, 1, 2, 5])
    if (chance(0.06)) world.paused = !world.paused
    if (chance(0.12)) {
      const count = pick([1, 1, 3, 70])
      for (let index = 0; index < count; index += 1) {
        created += 1
        schedules.push({ id: `job-${created}`, dueAt: now + int(-60, 60) * 1_000 })
      }
    }
    if (crowded && schedules.length <= SAMPLE && chance(0.15)) {
      for (let index = 0; index < SAMPLE + 100; index += 1) {
        schedules.push({ id: `ended-${now}-${index}`, dueAt: now - index * 10, ended: true })
      }
    }
    // Runs start, or their schedules are removed: the newest ones, some, or all.
    if (chance(0.1)) {
      const kept = pick([0, 0, 0.5, 0.9])
      const live = schedules.filter(({ ended }) => !ended)
      const stay = new Set(live.slice(0, Math.floor(live.length * kept)))
      schedules = schedules.filter((item) => item.ended || stay.has(item))
    }
    if (chance(0.02)) schedules = schedules.filter(({ ended }) => !ended)
  }

  let seen: Seen | null = null
  let readFails = false
  let listFails = false
  const queue = {
    name: 'orders',
    opts: { prefix: 'bull' },
    keys: { '': 'p:' },
    client: Promise.resolve({
      info: async () => 'connected_clients:3',
      client: async () => {
        if (listFails) throw new Error('Connection is closed.')
        const named = hidden ? 0 : world.workers
        return Array.from({ length: named }, (_, id) => `id=${id} name=${NAME} age=1`).join('\n')
      },
      durabullQueueSignals: async (...args: Array<string | number>) => {
        if (readFails) throw new Error('Connection is closed.')
        const waiting = world.paused ? 0 : world.waiting
        const working = waiting > 0 && world.workers > 0
        if (working) world.completed += 1
        const due = (minutes: number) =>
          schedules.filter((item) => now - item.dueAt >= minutes * MINUTE_MS)
        seen = {
          at: now,
          waiting,
          paused: world.paused,
          workers: world.workers,
          late: due(graceMinutes).flatMap(({ id, ended }) => (ended ? [] : [id])),
          listFailed: listFails,
        }
        const past = args[9] === '' ? [] : due(graceMinutes).sort((a, b) => b.dueAt - a.dueAt)
        const newest = past.slice(0, SAMPLE)
        const follow = new Set(newest.length === SAMPLE ? args.slice(11) : [])
        const checked = [...newest, ...past.slice(SAMPLE).filter(({ id }) => follow.has(id))]
        const overdue = checked.flatMap(({ id, dueAt, ended }) =>
          ended ? [] : [id, dueAt, 0, dueAt]
        )
        const state = [now, world.paused ? 1 : 0, working ? 1 : 0, world.added, 0]
        return [...state, newest.length, 0, overdue, waiting]
      },
    }),
  } as unknown as SignalQueue

  const reads: Seen[] = []
  const wrong: string[] = []
  const undecided = new Map<string, number>()
  const counts = { polls: 0, certain: 0, fired: 0 }
  let stored: unknown = null
  let cursor: CursorState | null = null
  /** Of the open incident about schedules, and all that it is about. */
  let open: { announcement: Announcement; late: string[] } | null = null
  const noMetrics = { count: 0, dataPoints: [], prevTS: 0, prevCount: 0 }

  for (let poll = 0; poll < 60; poll += 1) {
    now += gaps && chance(0.05) ? int(2, 12) * MINUTE_MS : interval + int(0, 400)
    change()
    readFails = failures && chance(0.15)
    listFails = failures && chance(0.15)
    seen = null
    const follow = open?.announcement.follow ?? []
    const { signals } = await readQueueSignals(queue, plan.signals, createWorkerNames(), {
      follow,
      followsAll: follow.length > 0 && open?.announcement.followsSome !== true,
    })
    if (seen) reads.push(seen)
    const current = seen as Seen | null
    const capturedAt = new Date(now)
    const jobCounts = { failed: 0, waiting: 0, active: 0, completed: world.completed }
    const sampled: QueueSnapshot = {
      queueName: 'orders',
      connectionName: 'Redis',
      jobCounts,
      failedMetrics: noMetrics,
      completedMetrics: noMetrics,
      readAt: now,
      // An interrupted evaluation is repeated from what is stored.
      signals: signals && chance(0.2) ? compactSignals(signals) : signals,
    }
    const history = advanceHistory({
      previous: restoreHistory(JSON.parse(JSON.stringify(stored))),
      cursor,
      snapshot: sampled,
      capturedAt,
      plan,
      pollIntervalMs: interval,
    })
    stored = serializeHistory(history)
    cursor = { lastCheckedAt: capturedAt, lastFailedCount: 0, lastCompletedCount: world.completed }
    counts.polls += 1

    /** Polls that could tell within the last `minutes`, and the one before. */
    const during = (minutes: number, tells: (read: Seen) => boolean = () => true) => {
      const usable = reads.filter(tells)
      const first = usable.findIndex((read) => read.at > now - minutes * MINUTE_MS)
      return first === -1 ? usable.slice(-1) : usable.slice(Math.max(0, first - 1))
    }
    const heldFor = (minutes: number, holds: (read: Seen) => boolean, tells?: typeof holds) => {
      const polls = during(minutes, tells)
      return (
        polls.every(holds) &&
        now - (polls[0]?.at ?? now) >= minutes * MINUTE_MS &&
        polls.every((read, index) => index === 0 || read.at - (polls[index - 1]?.at ?? 0) <= maxGap)
      )
    }
    for (const item of rules) {
      const evaluation = evaluateRule(item, { ...sampled, history }, cursor, capturedAt)
      const { triggered, available } = evaluation
      if (triggered) counts.fired += 1
      let isTrue: boolean
      let minutes: number
      if (item.type === 'backlog') {
        minutes = backlogMinutes
        const holds = (read: Seen) => read.waiting >= minWaiting
        isTrue = triggered ? heldFor(minutes, holds) : during(minutes).some((read) => !holds(read))
      } else if (item.type === 'workers_missing') {
        minutes = missingMinutes
        const needless = (read: Seen) => onlyWhenWaiting && read.waiting === 0
        const holds = (read: Seen) => read.workers < minWorkers && !needless(read)
        const tells = (read: Seen) => !read.listFailed || needless(read)
        isTrue = triggered
          ? heldFor(minutes, holds, tells)
          : during(minutes, tells).some((read) => !holds(read))
      } else {
        minutes = graceMinutes
        const late: string[] = current?.late ?? []
        if (triggered) {
          const { missedSchedules } = evaluation.context as { missedSchedules: number }
          // Behind too many ended ones, only some can be seen.
          const inSight = schedules.length <= SAMPLE
          isTrue =
            current?.paused === false &&
            (inSight ? missedSchedules === late.length : missedSchedules <= late.length)
        } else {
          const about = open ? late.filter((id) => open?.late.includes(id)) : late
          isTrue = about.length === 0 || during(minutes).some((read) => read.paused)
        }
        if (evaluation.missed && !open) {
          const { announcement } = planAnnouncement(evaluation.missed, null, now, 5 * MINUTE_MS)
          // Behind too many ended ones, an incident speaks for those it could see, as documented.
          const visible = evaluation.missed.late.map(({ id }) => id)
          open = { announcement, late: signals?.schedules?.truncated ? visible : late }
        } else if (!triggered && available !== false) open = null
      }
      if (available === false) {
        const count = (undecided.get(item.type) ?? 0) + 1
        undecided.set(item.type, count)
        // With named workers, no failures and no gap, only the time before the first poll is unknown.
        // A queue that was not in use then is left alone, as documented.
        const inUse = !hidden && (reads[0]?.workers ?? 0) > 0
        const clear = inUse && !failures && !gaps && schedules.length <= SAMPLE
        if (clear && (count - 3) * interval > minutes * MINUTE_MS) {
          wrong.push(`${item.type} undecided ${count} times at ${poll}: ${evaluation.summary}`)
        }
        continue
      }
      counts.certain += 1
      undecided.set(item.type, 0)
      if (!isTrue) {
        wrong.push(
          `${item.type} ${JSON.stringify(item.config)} says ${triggered} at poll ${poll}: ${JSON.stringify(during(minutes).slice(-8))} ${JSON.stringify(evaluation.context)}`
        )
      }
    }
  }
  return { wrong, counts, about: JSON.stringify({ hidden, failures, gaps, interval }) }
}

describe('certain verdicts about workers, backlogs and schedules', () => {
  it('are never wrong, and come in time', async () => {
    const warn = console.warn
    // Every failed read is reported, and there are thousands.
    console.warn = () => {}
    const problems: string[] = []
    const total = { polls: 0, certain: 0, fired: 0 }
    try {
      for (let seed = FIRST; seed < FIRST + RUNS; seed += 1) {
        const { wrong, counts, about } = await run(seed)
        for (const key of Object.keys(total) as Array<keyof typeof total>) total[key] += counts[key]
        if (wrong.length > 0) problems.push(`seed ${seed} ${about} (${wrong.length}): ${wrong[0]}`)
      }
    } finally {
      console.warn = warn
    }
    console.log(total, `${problems.length} of ${RUNS} runs with problems`)
    expect(problems.slice(0, 12)).toEqual([])
    expect(total.fired).toBeGreaterThan(RUNS)
  }, 120_000)
})
