import { expect, test } from '@playwright/test'

// Scrollbars that take up space, as on Windows. Headless Chromium hides them by default.
test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } })

// At 420 px the table fills the page, so its footer could move as well.
for (const [width, height] of [
  [1280, 800],
  [1280, 420],
  [375, 800],
]) {
  test(`Queues: a late offer moves nothing at ${width}x${height}`, async ({ page }) => {
    await page.setViewportSize({ width, height })
    // Frame by frame: where everything clickable was right before the offer, and right after.
    await page.addInitScript(() => {
      const seen = { before: [] as string[], after: null as string[] | null }
      Object.assign(window, { seen })
      const look = () => {
        const main = document.querySelector('main')
        if (main?.querySelector('tbody a')) {
          const offer = main.querySelector('section[aria-label="Suggested alerts"]')
          const positions = [...main.querySelectorAll('a, button, input, tr')]
            .filter((element) => !offer?.contains(element))
            .map((element) => {
              const { x, y, width, height } = element.getBoundingClientRect()
              return `${element.textContent?.slice(0, 20)} ${[x, y, width, height].map(Math.round)}`
            })
          if (offer) seen.after = positions
          else seen.before = positions
        }
        if (!seen.after) requestAnimationFrame(look)
      }
      requestAnimationFrame(look)
    })
    await page.goto('/iframe.html?id=web-screens-connection-queues--late-offer&viewMode=story')
    const offer = page.getByRole('button', { name: 'Choose alerts' })
    await offer.waitFor()
    await page.waitForFunction(() => (window as unknown as { seen: { after: unknown } }).seen.after)
    const { before, after } = await page.evaluate(
      () => (window as unknown as { seen: { before: string[]; after: string[] } }).seen
    )
    expect(before.length).toBeGreaterThan(5)
    expect(after).toEqual(before)
    await offer.click()
    await expect(page.getByRole('dialog', { name: 'Suggested alerts' })).toBeVisible()
  })
}
