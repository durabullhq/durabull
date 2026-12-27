import { expect, type Page, test } from '@playwright/test'

const story = (id: string) => `/iframe.html?id=web-screens-connection-queues--${id}&viewMode=story`

async function openDialog(page: Page) {
  await page.getByRole('button', { name: 'Choose alerts' }).click()
  const dialog = page.getByRole('dialog', { name: 'Suggested alerts' })
  await dialog.getByRole('checkbox').first().waitFor()
  return dialog
}

test('Suggested alerts: the offer comes above the queues, which never move', async ({ page }) => {
  // Where the table is in every frame, from the first one that shows it.
  await page.addInitScript(() => {
    const seen: number[] = []
    Object.assign(window, { seen })
    const look = () => {
      const row = document.querySelector('main tbody tr')
      if (row) seen.push(Math.round(row.getBoundingClientRect().y))
      requestAnimationFrame(look)
    }
    look()
  })
  await page.goto(story('offer-with-queues'))
  const offer = page.getByRole('region', { name: 'Suggested alerts' })
  await offer.waitFor()
  const table = page.locator('main table').first()
  const offerBox = await offer.boundingBox()
  const tableBox = await table.boundingBox()
  expect(offerBox && tableBox && offerBox.y + offerBox.height <= tableBox.y).toBe(true)
  await page.waitForFunction(() => (window as unknown as { seen: number[] }).seen.length > 20)
  const seen = await page.evaluate(() => (window as unknown as { seen: number[] }).seen)
  expect(new Set(seen).size).toBe(1)
})

for (const [width, height] of [
  [1280, 560],
  [375, 667],
]) {
  test(`Suggested alerts: the buttons stay in view at ${width}x${height}`, async ({ page }) => {
    await page.setViewportSize({ width, height })
    await page.goto(story('queues-without-alerts'))
    const dialog = await openDialog(page)
    await expect(dialog.getByRole('button', { name: /^Turn on/ })).toBeInViewport({ ratio: 1 })
    await expect(dialog.getByRole('button', { name: 'Not now' })).toBeInViewport({ ratio: 1 })
    await expect(dialog.getByRole('combobox')).toBeInViewport({ ratio: 1 })
    // Only the list scrolls, and the last choice can be reached.
    expect(await dialog.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(0)
    const last = dialog.getByRole('checkbox').last()
    await last.scrollIntoViewIfNeeded()
    await expect(last).toBeInViewport({ ratio: 1 })
  })
}

test.describe('on a touch screen', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 375, height: 800 } })

  test('Suggested alerts: the whole row and the buttons are easy to hit', async ({ page }) => {
    await page.goto(story('queues-without-alerts'))
    const height = async (name: string | RegExp) =>
      (await page.getByRole('button', { name }).boundingBox())?.height ?? 0
    await page.getByRole('button', { name: 'Choose alerts' }).waitFor()
    expect(await height('Not now')).toBeGreaterThanOrEqual(40)
    expect(await height('Choose alerts')).toBeGreaterThanOrEqual(40)

    const dialog = await openDialog(page)
    // Starts scaled down.
    await expect.poll(() => height(/^Turn on/)).toBeGreaterThanOrEqual(40)
    expect(await height('Not now')).toBeGreaterThanOrEqual(40)
    const first = dialog.getByRole('checkbox').first()
    await expect(first).toBeChecked()
    // The explanation, far from the checkbox and the name.
    const box = await dialog.locator('fieldset > div').first().boundingBox()
    if (!box) throw new Error('No row')
    await page.touchscreen.tap(box.x + box.width - 6, box.y + box.height - 6)
    await expect(first).not.toBeChecked()
  })
})
