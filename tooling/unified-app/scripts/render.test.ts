import { describe, expect, it } from 'bun:test'
import { resolve } from 'node:path'
import { deployUrl, type ReleaseTools, release } from './render'

const DIGEST = 'a'.repeat(64)
const IMAGE = `ghcr.io/durabullhq/durabull@sha256:${DIGEST}`
const NEW = '1'.repeat(40)
const OLD = '0'.repeat(40)
const KEY = 'synthetic-key'
const HOOK = `https://api.render.com/deploy/srv-synthetic?key=${KEY}`
const input = { image: IMAGE, buildId: NEW, hookUrl: HOOK }

/** Render and the product, as a list of builds that answer one poll after the other. */
function fake(builds: Array<string | null>, options: { hook?: number | Error; site?: number } = {}) {
  let clock = 0
  let poll = 0
  const requests: string[] = []
  const logs: string[] = []
  const tools: ReleaseTools = {
    now: () => clock,
    sleep: async (ms) => {
      clock += ms
    },
    log: (message) => logs.push(message),
    fetch: async (address, init) => {
      requests.push(`${init?.method ?? 'GET'} ${address}`)
      if (address.startsWith('https://api.render.com/')) {
        if (options.hook instanceof Error) throw options.hook
        return new Response(null, { status: options.hook ?? 200 })
      }
      if (address.endsWith('/api/app/version')) {
        const build = builds[Math.min(poll++, builds.length - 1)]
        return build ? Response.json({ buildId: build }) : new Response('Bad gateway', { status: 502 })
      }
      if (address.endsWith('/api/health')) return Response.json({ status: 'ok' })
      const isSite = address === 'https://durabull.io/'
      return new Response('<html>', {
        status: isSite ? (options.site ?? 200) : 200,
        headers: { 'content-type': 'text/html' },
      })
    },
  }
  return { tools, requests, logs, polls: () => poll }
}

describe('release', () => {
  it('deploys exactly the tested image and waits until the traffic has moved', async () => {
    const world = fake([OLD, null, NEW, OLD, NEW, NEW, NEW])
    await release(input, world.tools)
    expect(world.requests[0]).toBe(`POST ${HOOK}&imgURL=${encodeURIComponent(IMAGE)}`)
    expect(world.polls()).toBe(7)
    expect(world.requests.filter((request) => request.startsWith('POST'))).toHaveLength(1)
    expect(world.logs.at(-1)).toBe(`Live: build ${NEW}`)
  })

  it('fails when the old release keeps answering', async () => {
    const world = fake([OLD])
    await expect(release(input, world.tools)).rejects.toThrow(
      `Not live after 20 minutes; https://app.durabull.io answers with build ${OLD}`
    )
  })

  it('fails when the site is broken although the app is live', async () => {
    const world = fake([NEW], { site: 500 })
    await expect(release(input, world.tools)).rejects.toThrow('https://durabull.io/ answers 500')
  })

  it.each([
    { name: 'refused', hook: 401 },
    { name: 'unreachable', hook: new Error(`Unable to connect to ${HOOK}`) },
  ])('does not reveal the hook when it is $name', async ({ hook }) => {
    const world = fake([OLD], { hook })
    const error = await release(input, world.tools).catch((reason: Error) => reason)
    expect(error).toBeInstanceOf(Error)
    expect(String((error as Error).stack) + world.logs.join()).not.toContain(KEY)
    expect(world.polls()).toBe(0)
  })
})

describe('deployUrl', () => {
  it.each([
    { name: 'a tag that can move', change: { image: 'ghcr.io/durabullhq/durabull:cloud' } },
    { name: 'another repository', change: { image: `ghcr.io/other/durabull@sha256:${DIGEST}` } },
    { name: 'a short commit', change: { buildId: '1234567' } },
    { name: 'no hook', change: { hookUrl: undefined } },
    { name: 'a hook elsewhere', change: { hookUrl: `https://example.test/?key=${KEY}` } },
    { name: 'a hook without encryption', change: { hookUrl: HOOK.replace('https', 'http') } },
  ])('refuses $name', ({ change }) => {
    expect(() => deployUrl({ ...input, ...change })).toThrow()
  })
})

describe('the workflows', () => {
  const workflow = (name: string) =>
    Bun.file(resolve(import.meta.dir, '../../../.github/workflows', name)).text()

  it('never let a version tag deploy the self-hosted image', async () => {
    expect(await workflow('docker-publish.yml')).not.toContain('CLOUD_DEPLOY_HOOK_URL')
  })

  it('hand the hook to nothing but this script', async () => {
    for (const name of ['ci.yml', 'render-redeploy.yml']) {
      const lines = (await workflow(name)).split('\n')
      const uses = lines.filter((line) => line.includes('CLOUD_DEPLOY_HOOK_URL'))
      expect(uses.map((line) => line.trim())).toEqual([
        'CLOUD_DEPLOY_HOOK_URL: ${{ secrets.CLOUD_DEPLOY_HOOK_URL }}',
      ])
    }
  })
})
