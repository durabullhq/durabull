import { describe, expect, it } from 'vitest'
import { createGtagShim, isCanonicalAnalyticsHost } from './google-analytics'

describe('MarketingGoogleAnalytics helpers', () => {
  it('pushes an Arguments object (not a plain Array) to window.dataLayer for gtag.js compatibility', () => {
    const mockWindow = {} as Window
    const gtag = createGtagShim(mockWindow)
    gtag('config', 'G-TEST1234')

    expect(mockWindow.dataLayer).toHaveLength(1)
    const entry = mockWindow.dataLayer?.[0]
    expect(Object.prototype.toString.call(entry)).toBe('[object Arguments]')
    expect(Array.isArray(entry)).toBe(false)
    expect(Array.from(entry as ArrayLike<unknown>)).toEqual(['config', 'G-TEST1234'])
  })

  it('enables analytics only on the canonical production durabull.io hostname', () => {
    expect(isCanonicalAnalyticsHost('durabull.io', 'https://durabull.io')).toBe(true)
    expect(isCanonicalAnalyticsHost('DURABULL.IO', 'https://durabull.io')).toBe(true)
    expect(isCanonicalAnalyticsHost('beta.durabull.io', 'https://durabull.io')).toBe(false)
    expect(isCanonicalAnalyticsHost('beta.durabull.io', 'https://beta.durabull.io')).toBe(false)
    expect(isCanonicalAnalyticsHost('localhost', 'https://durabull.io')).toBe(false)
  })
})
