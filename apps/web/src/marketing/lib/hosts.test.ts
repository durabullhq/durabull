import { afterEach, describe, expect, it } from 'vitest'
import { isMarketingHost, marketingRewrite } from './hosts'

describe('marketing host & SSR/client surface rewrite parity', () => {
  afterEach(() => {
    delete document.documentElement.dataset.surface
  })

  it('uses SSR data-surface="marketing" in the browser even for runtime beta hosts', () => {
    document.documentElement.dataset.surface = 'marketing'
    const rewritten = marketingRewrite.input({ url: new URL('https://beta.durabull.io/pricing/') })
    expect(rewritten?.pathname).toBe('/~marketing/pricing/')
  })

  it('uses SSR data-surface="dashboard" in the browser to avoid misrouting dashboard hosts', () => {
    document.documentElement.dataset.surface = 'dashboard'
    const rewritten = marketingRewrite.input({ url: new URL('https://durabull.io/login') })
    expect(rewritten).toBeUndefined()
  })

  it('falls back to configured marketing hosts when data-surface is absent', () => {
    expect(isMarketingHost('durabull.io')).toBe(true)
    expect(isMarketingHost('app.durabull.io')).toBe(false)
    const rewritten = marketingRewrite.input({ url: new URL('https://durabull.io/about/') })
    expect(rewritten?.pathname).toBe('/~marketing/about/')
  })
})
