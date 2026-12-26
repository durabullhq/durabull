import { Job, type JobJsonRaw, type Queue } from 'bullmq'

/** One failure of one job, as it was read from Redis. */
export interface Failure {
  jobId: string
  failedAt: number
  /**
   * Which run of the job failed. BullMQ writes a new start time and counts up with every run, so
   * this tells two failures apart that happened in the same millisecond.
   */
  run: string
}

/** The fields a run is made of. BullMQ's names for: start time, runs started, runs finished. */
export const RUN_FIELDS = ['processedOn', 'ats', 'atm'] as const
const MAX_RUN_LENGTH = 64
/** Lua: the run of a job from the replies for RUN_FIELDS. */
export const RUN_IN_LUA = `local function toRun(a, b, c)
  return string.sub((a or '') .. ':' .. (b or '') .. ':' .. (c or ''), 1, ${MAX_RUN_LENGTH})
end`

export function toRun(fields: Array<string | null>): string {
  return fields
    .map((field) => field ?? '')
    .join(':')
    .slice(0, MAX_RUN_LENGTH)
}

/**
 * Goes in front of BullMQ's own retry script and answers as BullMQ does for a job that is not in
 * the failed state. Redis runs both as one script, so nothing can happen in between.
 */
const SAME_FAILURE = `do
  ${RUN_IN_LUA}
  local failedAt = redis.call('ZSCORE', KEYS[#KEYS], ARGV[#ARGV - 2])
  local fields = redis.call('HMGET', KEYS[#KEYS - 1], ${RUN_FIELDS.map((f) => `'${f}'`).join(', ')})
  if not failedAt or tonumber(failedAt) ~= tonumber(ARGV[#ARGV - 1])
    or toRun(unpack(fields, 1, 3)) ~= ARGV[#ARGV] then
    return -3
  end
end
`
/** BullMQ adds its version to the name. */
const RETRY_COMMAND = 'reprocessJob:'

type Client = Awaited<Queue['client']>
type Command = (args: Array<string | number>) => Promise<unknown>

/** BullMQ's retry command with the check in front. It takes the keys and arguments of both. */
function getGuardedCommand(client: Client, name: string): { call: Command; numberOfKeys: number } {
  const guarded = `durabull:${name}`
  // ioredis keeps the scripts that were defined on a client, so BullMQ's text is not copied here.
  const scripts = client.scriptsSet as Record<string, { lua: string; numberOfKeys: number }>
  const script = scripts[name]
  if (typeof script?.lua !== 'string' || typeof script.numberOfKeys !== 'number') {
    throw new Error('This version of BullMQ has no retry script that can be checked')
  }
  const commands = client as unknown as Record<string, Command>
  if (!commands[guarded]) {
    client.defineCommand(guarded, {
      lua: SAME_FAILURE + script.lua,
      numberOfKeys: script.numberOfKeys + 2,
    })
  }
  return { call: (args) => commands[guarded](args), numberOfKeys: script.numberOfKeys }
}

/**
 * Retries a job with BullMQ's `Job.retry()`, only if it is still failed because of this very
 * failure. Otherwise it rejects with the error of a job that is not in the failed state.
 */
export async function retryFailure(
  queue: Queue,
  client: Client,
  { jobId, failedAt, run }: Failure,
  opts: string
): Promise<void> {
  const guardedClient = new Proxy(client, {
    get(target, name, receiver) {
      if (typeof name !== 'string' || !name.startsWith(RETRY_COMMAND)) {
        return Reflect.get(target, name, receiver)
      }
      return (args: Array<string | number>) => {
        const { call, numberOfKeys } = getGuardedCommand(target, name)
        return call([
          ...args.slice(0, numberOfKeys),
          queue.toKey(jobId),
          queue.toKey('failed'),
          ...args.slice(numberOfKeys),
          jobId,
          failedAt,
          run,
        ])
      }
    },
  })
  const guardedQueue: Queue = Object.create(queue, {
    client: { value: Promise.resolve(guardedClient) },
  })
  // retry() needs only the id and options, so the payload stays in Redis.
  await Job.fromJSON(guardedQueue, { id: jobId, opts } as JobJsonRaw, jobId).retry()
}
