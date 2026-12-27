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
    await page.goto('/iframe.html?id=web-screens-connection-queues--late-offer&viewMode=story')
    const offer = page.getByRole('button', { name: 'Choose alerts' })
    await offer.waitFor()
    // Both layouts are measured in one task. Between two frames, other things change as well, such
    // as the label of the discovery button.
    const { without, withOffer } = await page.evaluate(() => {
      const main = document.querySelector('main')
      const section = main?.querySelector('section[aria-label="Suggested alerts"]')
      if (!main || !section) throw new Error('No offer')
      let block = section as HTMLElement
      while (block.parentElement?.childElementCount === 1) block = block.parentElement
      const positions = () =>
        [...main.querySelectorAll('a, button, input, tr')]
          .filter((element) => !section.contains(element))
          .map((element) => {
            const { x, y, width, height } = element.getBoundingClientRect()
            return `${element.textContent?.slice(0, 20)} ${[x, y, width, height].map(Math.round)}`
          })
      const withOffer = positions()
      block.style.display = 'none'
      const without = positions()
      block.style.display = ''
      return { without, withOffer }
    })
    expect(withOffer.length).toBeGreaterThan(5)
    expect(withOffer).toEqual(without)
    await offer.click()
    await expect(page.getByRole('dialog', { name: 'Suggested alerts' })).toBeVisible()
  })
}
