import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DEMO_PATH, demoExits, demoHref, isDemoPath, rememberDemoOrigin } from './demo'

const at = (path: string) => new URL(path, 'https://app.durabull.io') as unknown as Location

afterEach(() => window.sessionStorage.clear())

describe('demo address', () => {
  it('matches the demo and nothing that belongs to an organization', () => {
    for (const path of ['/~demo', '/~demo/', '/~demo/acme/c/demo-redis/queues/a%2Fb']) {
      expect(isDemoPath(path), path).toBe(true)
    }
    // "demo" is a valid slug that somebody may already use.
    for (const path of ['/', '/demo', '/demo/c/x/queues', '/~demos', '/acme/~demo', '/login']) {
      expect(isDemoPath(path), path).toBe(false)
    }
  })

  it('can never be made from an organization name', () => {
    expect(DEMO_PATH.slice(1)).not.toMatch(/^[a-z0-9-]+$/)
  })
})

describe('leaving the demo', () => {
  it('leads back to the organization that opened it, also after a refresh', () => {
    rememberDemoOrigin(at(demoHref('acme')), window.sessionStorage)
    rememberDemoOrigin(at('/~demo/acme/c/demo-redis/queues'), window.sessionStorage)
    expect(demoExits()).toEqual({
      signedIn: true,
      connect: '/acme/connections?create=1',
      leave: '/acme',
    })
  })

  it('offers an account to someone who came without one', () => {
    window.sessionStorage.setItem('durabull:demo-organization', 'acme')
    rememberDemoOrigin(at('/~demo/'), window.sessionStorage)
    expect(demoExits()).toEqual({ signedIn: false, connect: '/signup', leave: '/login' })
  })

  it('never leads to another site', () => {
    for (const slug of ['/evil.example', '\\evil.example', '//evil.example', 'javascript:1']) {
      rememberDemoOrigin(at(demoHref(slug)), window.sessionStorage)
      const { connect, leave } = demoExits()
      for (const href of [connect, leave]) {
        expect(new URL(href, 'https://app.durabull.io').origin).toBe('https://app.durabull.io')
      }
    }
  })
})

it('no page of the real app imports the demo or its data', () => {
  const src = resolve(__dirname, '..')
  const importers = readdirSync(src, { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.tsx?$/.test(file) && !file.startsWith('demo/') && !file.includes('.test.'))
    .filter((file) =>
      /['"](@|\.{1,2})(\/\.\.)*\/demo\//.test(readFileSync(join(src, file), 'utf8'))
    )
  expect(importers).toEqual(['main.tsx'])
  expect(readFileSync(join(src, 'main.tsx'), 'utf8')).toContain("import('./demo/start')")
})
