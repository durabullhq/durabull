import { readFileSync } from 'node:fs'
import { expect, type Page, test } from '@playwright/test'

const index = JSON.parse(readFileSync(new URL('../dist/index.json', import.meta.url), 'utf8')) as {
  entries: Record<string, { id: string; type: string; title: string; name: string }>
}
for (const story of Object.values(index.entries).filter((entry) => entry.type === 'story')) {
  test(`${story.title} / ${story.name}`, async ({ page }) => {
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))
    page.on('console', (message) => {
      if (
        message.type() === 'error' &&
        /Missing Storybook fixture|Public Storybook blocked|Cannot read|TypeError|ZodError/.test(
          message.text()
        )
      )
        errors.push(message.text())
    })
    await page.goto(`/iframe.html?id=${story.id}&viewMode=story`)
    await expect(page.locator('body')).toHaveClass(/sb-show-main/)
    await page.waitForTimeout(700)
    await expect(page.locator('.sb-errordisplay')).not.toBeVisible()
    await expect(page.getByText('Something went wrong!', { exact: true })).not.toBeVisible()
    expect(errors).toEqual([])
    if (story.title.startsWith('MCP Apps') && !['Connecting', 'Read Error'].includes(story.name)) {
      const frame = page.frameLocator('iframe[title="Durabull MCP app"]')
      await expect(frame.locator('#app')).not.toContainText('Connecting to Durabull')
      await expect(frame.locator('[role="alert"]')).not.toBeVisible()
    }
  })
}

test('MCP navigation calls local read tools and records assistant requests', async ({ page }) => {
  await page.goto('/iframe.html?id=mcp-apps-queue--in-chat-gpt&viewMode=story')
  const app = page.frameLocator('iframe[title="Durabull MCP app"]')
  await app.getByRole('button', { name: 'Browse jobs', exact: true }).click()
  await expect(app.getByRole('button', { name: 'job-1042', exact: true })).toBeVisible()
  await app.getByRole('button', { name: 'job-1042', exact: true }).click()
  await app.getByRole('button', { name: /retry/i }).click()
  await page.getByText(/Host activity/).click()
  await expect(page.locator('details pre')).toContainText('get_job')
  await expect(page.locator('details pre')).toContainText(/retry/i)
})

test('a group retry reports what happened to the confirmed jobs', async ({ page }) => {
  await page.goto('/iframe.html?id=web-components-failed-job-groups--default&viewMode=story')
  await page.getByRole('button', { name: /^Retry these: 412 jobs/ }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Retry these' }).click()
  await expect(page.getByText('Retried 409 of 412 jobs')).toBeVisible()
})

test('controlled job options remain editable', async ({ page }) => {
  await page.goto('/iframe.html?id=web-components-job-options-fields--default&viewMode=story')
  const attempts = page.getByLabel('Attempts', { exact: true })
  await attempts.fill('5')
  await expect(attempts).toHaveValue('5')
})

test('theme and mobile viewport use production styles', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(
    '/iframe.html?id=foundations-primitives--buttons&viewMode=story&globals=theme:dark'
  )
  await expect(page.locator('html')).toHaveClass(/dark/)
  await expect(page.getByRole('button', { name: 'default · sm', exact: true })).toBeVisible()
})

test('secret visibility toggles without changing its value', async ({ page }) => {
  await page.goto('/iframe.html?id=web-components-secret-input--default&viewMode=story')
  const input = page.getByPlaceholder('Enter a secret')
  await expect(input).toHaveAttribute('type', 'password')
  await page.getByRole('button', { name: 'Show secret', exact: true }).click()
  await expect(input).toHaveAttribute('type', 'text')
  await expect(input).toHaveValue('demo-secret-only')
})

test('scheduled job detail renders the editable production form', async ({ page }) => {
  await page.goto('/iframe.html?id=web-screens-connection-scheduler-detail--default&viewMode=story')
  await expect(page.getByLabel('Job name', { exact: true })).toHaveValue('send-summary')
})

test('MCP operation receipts refresh state through read tools', async ({ page }) => {
  await page.goto('/iframe.html?id=mcp-apps-operation-receipt--job-retried&viewMode=story')
  const app = page.frameLocator('iframe[title="Durabull MCP app"]')
  await expect(app.getByRole('region', { name: 'Operation result' })).toBeVisible()
  await app.getByRole('button', { name: 'Inspect current state', exact: true }).click()
  await page.getByText(/Host activity/).click()
  await expect(page.locator('details pre')).toHaveText('get_job')
})

test('MCP detail cards keep connection navigation, job search and state filtering', async ({
  page,
}) => {
  await page.goto('/iframe.html?id=mcp-apps-job--in-chat-gpt&viewMode=story')
  const app = page.frameLocator('iframe[title="Durabull MCP app"]')
  const nav = app.getByRole('navigation', { name: 'Connection views' })
  await nav.getByRole('button', { name: 'Find job', exact: true }).click()
  await app.getByLabel('Find job by exact ID across queues').fill('job-1042')
  await app.getByLabel('Find job by exact ID across queues').press('Enter')
  await expect(app.getByRole('heading', { name: 'job-1042' })).toBeVisible()
  await app.getByRole('button', { name: 'job-1042', exact: true }).click()
  await app.getByRole('button', { name: 'Back', exact: true }).click()
  await nav.getByRole('button', { name: 'Workers', exact: true }).click()
  await expect(app.getByRole('heading', { name: 'Workers' })).toBeVisible()
  await expect(app.getByText('Structured response', { exact: true })).toBeVisible()
  await page.getByText(/Host activity/).click()
  await expect(page.locator('details pre')).toHaveText('find_job\nget_job\nget_workers')
})

test('MCP job list filters by state through the select', async ({ page }) => {
  await page.goto('/iframe.html?id=mcp-apps-job-list--in-chat-gpt&viewMode=story')
  const app = page.frameLocator('iframe[title="Durabull MCP app"]')
  await app.getByRole('group', { name: 'Job state' }).getByRole('button').click()
  await app.getByRole('option', { name: 'Failed' }).click()
  await expect(app.getByRole('heading', { name: 'Failed jobs' })).toBeVisible()
})

test('outbound addresses are shown while connecting the first Redis', async ({ page }) => {
  await page.goto('/iframe.html?id=web-components-organization-onboarding--default&viewMode=story')
  await expect(page.getByText('203.0.113.7, 198.51.100.0/24', { exact: true })).toBeVisible()
})

test('outbound addresses are shown when adding a connection', async ({ page }) => {
  await page.goto(
    '/iframe.html?id=web-components-settings-connections-settings-page--default&viewMode=story'
  )
  await page.getByRole('button', { name: 'Add connection' }).click()
  await expect(page.getByText('203.0.113.7, 198.51.100.0/24', { exact: true })).toBeVisible()
})

test('alert destinations keep their controls beside the description at 1280 px', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto(
    '/iframe.html?id=web-screens-organization-settings-destinations--default&viewMode=story'
  )
  const description = await page.getByText('Where incidents are sent').boundingBox()
  const button = await page.getByRole('button', { name: 'Add destination' }).boundingBox()
  if (!description || !button) throw new Error('The header is not visible')
  expect(button.y).toBeLessThan(description.y + description.height)
})

for (const width of [1280, 390]) {
  const connector = 'web-components-connections-private-redis-connector'
  /** Boxes whose content is wider than they are. A command and a table scroll in their own box. */
  const tooWide = (page: Page) =>
    page.evaluate(() =>
      [...document.querySelectorAll('*')]
        .filter(
          (box) =>
            box.tagName !== 'PRE' &&
            box.firstElementChild?.tagName !== 'TABLE' &&
            box.clientWidth > 1 &&
            box.scrollWidth > box.clientWidth &&
            (box === document.documentElement || getComputedStyle(box).overflowX !== 'visible')
        )
        .map((box) => `${box.tagName}.${box.className}: ${box.scrollWidth} in ${box.clientWidth}`)
    )
  const open = async (page: Page, story: string) => {
    await page.setViewportSize({ width, height: 900 })
    await page.goto(`/iframe.html?id=${connector}--${story}&viewMode=story`)
  }
  const createPrivate = async (page: Page, next = page.getByTestId('connector-command')) => {
    await page.getByLabel(/Redis is in a private network/).check()
    expect(await tooWide(page)).toEqual([])
    await page.getByLabel(/name/i).first().fill('Staging')
    await page.getByRole('button', { name: /^(Create connection|Connect)/ }).click()
    await expect(next).toBeVisible()
  }

  for (const [state, text] of [
    ['failing', 'cannot reach Redis'],
    ['offline', 'Connector offline'],
    ['revoked', 'No valid token'],
  ] as const) {
    test(`connector dialog fits its box at ${width} px: ${state}`, async ({ page }) => {
      await open(page, state)
      await expect(page.getByRole('dialog').getByText(text)).toBeVisible()
      expect(await tooWide(page)).toEqual([])
    })
  }

  test(`connector dialog fits its box at ${width} px: new token`, async ({ page }) => {
    await open(page, 'offline')
    await page.getByRole('button', { name: 'Replace token' }).click()
    expect(await tooWide(page)).toEqual([])
    await page.getByRole('button', { name: 'Replace', exact: true }).click()
    await expect(page.getByTestId('connector-command')).toBeVisible()
    expect(await tooWide(page)).toEqual([])
    await page.getByRole('button', { name: 'Bun', exact: true }).click()
    expect(await tooWide(page)).toEqual([])
  })

  test(`add connection fits its box at ${width} px: waiting`, async ({ page }) => {
    await open(page, 'settings-page-waiting')
    await page.getByRole('button', { name: 'Add connection' }).first().click()
    await createPrivate(page)
    await expect(page.getByText('Waiting for the connector')).toBeVisible()
    expect(await tooWide(page)).toEqual([])
    await expect(page.getByRole('button', { name: 'Finish later' })).toBeInViewport({ ratio: 1 })
  })

  test(`add connection fits its box at ${width} px: connected`, async ({ page }) => {
    await open(page, 'settings-page')
    await expect(page.getByText('Private network').first()).toBeVisible()
    expect(await tooWide(page)).toEqual([])
    await page.getByRole('button', { name: 'Connector', exact: true }).first().click()
    await expect(page.getByText('Redis answered in 14 ms.')).toBeVisible()
    expect(await tooWide(page)).toEqual([])
  })

  test(`add connection fits its box at ${width} px: finished`, async ({ page }) => {
    await open(page, 'settings-page')
    await page.getByRole('button', { name: 'Add connection' }).first().click()
    await createPrivate(page, page.getByText('Initial discovery complete'))
    await expect(page.getByRole('heading', { name: 'Connection added' })).toBeVisible()
    expect(await tooWide(page)).toEqual([])
  })

  test(`onboarding with a connector fits the page at ${width} px`, async ({ page }) => {
    await open(page, 'onboarding')
    await createPrivate(page)
    expect(await tooWide(page)).toEqual([])
    await expect(page.getByRole('button', { name: 'Finish later' })).toBeInViewport({ ratio: 1 })
  })
}
