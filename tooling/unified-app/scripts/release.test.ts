import { describe, expect, test } from 'bun:test'
import config from '../wrangler.jsonc'
import { type ReleaseTools, release, settingsProblems, type Version } from './release'

const vars = config.env.production.vars
const options = {
  vars,
  site: 'https://site.example',
  app: 'https://app.example',
  buildId: 'commit-of-this-release',
}

const plain = (name: string, text: string) => ({ name, type: 'plain_text', text })
const secret = (name: string) => ({ name, type: 'secret_text' })

/** Like production: what Git decides, what only the dashboard knows, and the bindings. */
function version(id: string, changes: Record<string, string | null> = {}): Version {
  const settings: Record<string, string | null> = {
    ...vars,
    STRIPE_PRICE_TEAM_MONTHLY: 'value-from-the-dashboard',
    ...changes,
  }
  const bindings = [
    { name: 'DURABULL_ROLLOUT', type: 'durable_object_namespace' },
    { name: 'ASSETS', type: 'assets' },
    ...Object.entries(settings).flatMap(([name, text]) => (text === null ? [] : [plain(name, text)])),
    ...['DATABASE_URL', 'STRIPE_WEBHOOK_SECRET'].map(secret),
  ]
  return { id, resources: { bindings } }
}
const without = (from: Version, name: string): Version => ({
  ...from,
  resources: { bindings: from.resources.bindings.filter((binding) => binding.name !== name) },
})

/** Plays Cloudflare. `states` is what a version's rollout answers, one after the other. */
class Cloudflare {
  live = 'old'
  log: string[] = []
  done: string[] = []
  clock = 0
  versions: Record<string, Version> = { old: version('old'), new: version('new') }
  states: Record<string, string[]> = { old: ['live'], new: ['rolling', 'rolling', 'live'] }
  running = options.buildId
  appStatus: number[] = []
  onUpload = () => {}
  onActivate = (_id: string) => {}

  tools: ReleaseTools = {
    read: async <T>(args: string[]) => {
      if (args[0] === 'deployments') {
        return { versions: [{ version_id: this.live, percentage: 100 }] } as T
      }
      return this.versions[args[2] ?? ''] as T
    },
    upload: async () => {
      this.done.push('upload')
      this.onUpload()
      return 'new'
    },
    activate: async (id) => {
      this.done.push(`activate ${id}`)
      this.onActivate(id)
      this.live = id
    },
    fetch: async (url) => {
      const { pathname } = new URL(url)
      const asked = /^\/__rollout\/(.+)$/.exec(pathname)?.[1]
      if (asked) {
        const states = this.states[asked] ?? []
        const state = states.length > 1 ? states.shift() : states[0]
        // Only the Worker of the live version knows its own id.
        if (asked !== this.live || !state) return new Response(null, { status: 404 })
        return Response.json({ state })
      }
      if (pathname === '/api/app/version') return Response.json({ buildId: this.running })
      return new Response('ok', { status: this.appStatus.shift() ?? 200 })
    },
    sleep: async (ms) => {
      this.clock += ms
    },
    now: () => this.clock,
    log: (message) => this.log.push(message),
  }
  release = () => release(this.tools, options)
}

describe('a release', () => {
  test('goes live once it is healthy', async () => {
    const cloudflare = new Cloudflare()
    expect(await cloudflare.release()).toBe('new')
    expect(cloudflare.done).toEqual(['upload', 'activate new'])
    expect(cloudflare.live).toBe('new')
  })

  test('is not taken back because of a single lost request', async () => {
    const cloudflare = new Cloudflare()
    cloudflare.appStatus = [200, 503, 200]
    await cloudflare.release()
    expect(cloudflare.live).toBe('new')
  })

  test.each([
    ['does not become healthy', (it: Cloudflare) => (it.states.new = ['rolling', 'failed'])],
    ['never answers', (it: Cloudflare) => (it.states.new = [])],
    ['hangs', (it: Cloudflare) => (it.states.new = ['rolling'])],
    ['serves errors', (it: Cloudflare) => (it.appStatus = Array(20).fill(503))],
    ['is not the build it should be', (it: Cloudflare) => (it.running = 'another commit')],
  ])('that %s is replaced by the previous one', async (_name, breakIt) => {
    const cloudflare = new Cloudflare()
    breakIt(cloudflare)
    await expect(cloudflare.release()).rejects.toThrow('old is live again')
    expect(cloudflare.live).toBe('old')
    expect(cloudflare.done.slice(0, 3)).toEqual(['upload', 'activate new', 'activate old'])
  })

  test('says so loudly if going back does not work either', async () => {
    const cloudflare = new Cloudflare()
    cloudflare.states.new = ['failed']
    cloudflare.onActivate = (id) => {
      if (id === 'old') throw new Error('Cloudflare is down')
    }
    await expect(cloudflare.release()).rejects.toThrow('GOING BACK FAILED')
  })
})

describe('nothing is activated', () => {
  const refused = async (cloudflare: Cloudflare, reason: string, done: string[] = ['upload']) => {
    const error = await cloudflare.release().then(
      () => null,
      (failure: Error) => failure
    )
    expect(error?.message).toContain(reason)
    expect(cloudflare.done).toEqual(done)
    expect(cloudflare.live).toBe('old')
    return error?.message ?? ''
  }

  test('while another place owns the background jobs, and not even built', async () => {
    const cloudflare = new Cloudflare()
    cloudflare.versions.old = version('old', { DURABULL_BACKGROUND_ENABLED: 'false' })
    await refused(cloudflare, 'would turn them on', [])
  })

  test('if the live version cannot be watched from here', async () => {
    const cloudflare = new Cloudflare()
    cloudflare.states.old = []
    await refused(cloudflare, 'does not tell this machine', [])
  })

  test.each(['DATABASE_URL', 'STRIPE_PRICE_TEAM_MONTHLY', 'DURABULL_ROLLOUT'])(
    'if %s got lost',
    async (name) => {
      const cloudflare = new Cloudflare()
      cloudflare.versions.new = without(version('new'), name)
      await refused(cloudflare, `${name} is missing`)
    }
  )

  test('if a dashboard setting changed, without telling its value', async () => {
    const cloudflare = new Cloudflare()
    cloudflare.versions.new = version('new', { STRIPE_PRICE_TEAM_MONTHLY: 'another-value' })
    const message = await refused(cloudflare, 'STRIPE_PRICE_TEAM_MONTHLY differs')
    expect(message + cloudflare.log.join()).not.toMatch(/another-value|value-from-the-dashboard/)
  })

  test('if someone else deployed meanwhile', async () => {
    const cloudflare = new Cloudflare()
    cloudflare.versions.other = version('other')
    cloudflare.onUpload = () => {
      cloudflare.live = 'other'
    }
    await expect(cloudflare.release()).rejects.toThrow('another version went live')
    expect(cloudflare.done).toEqual(['upload'])
  })
})

test('settings the application no longer reads may go', () => {
  const live = version('old', { DURABULL_DEMO_ENABLED: 'false', DURABULL_CONTAINER_FENCED: 'false' })
  expect(settingsProblems(live, version('new'), vars)).toEqual([])
})
