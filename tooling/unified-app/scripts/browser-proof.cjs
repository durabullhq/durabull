const { chromium } = require('@playwright/test')
const fs = require('node:fs')
const assert = require('node:assert/strict')
const fixture = JSON.parse(fs.readFileSync('/tmp/durabull-unified-fixture.json', 'utf8'))
const TARGET_URL = fixture.origin
assert.equal(
  new URL(TARGET_URL).hostname,
  '127.0.0.1',
  'Only the local Docker fixture is supported'
)
;(async () => {
  const browser = await chromium.launch({ headless: process.env.CI === 'true' })
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } })
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  try {
    for (const path of [
      '/',
      '/login',
      '/signup',
      '/invite/test-invite',
      '/consent',
      '/slack/install',
      '/test-org/c/test-connection/queues/test/jobs/1',
    ]) {
      const r = await page.request.get(TARGET_URL + path)
      assert.equal(r.status(), 200, path)
      assert.match(r.headers()['content-type'], /html/)
      assert.match(r.headers()['cache-control'], /private.*no-store/)
      const html = await r.text()
      assert.ok(!html.includes(fixture.email))
      assert.ok(html.includes('id="root"'))
    }
    const invalid = await page.request.get(TARGET_URL + '/assets/does-not-exist.js')
    assert.equal(invalid.status(), 404)
    await page.goto(TARGET_URL + '/')
    await page.getByTestId('login-form').waitFor()
    await page.goto(TARGET_URL + '/login?redirect=%2Fslack%2Finstall')
    await page.getByTestId('login-form').waitFor()
    assert.ok(page.url().includes('redirect='))
    await page.goto(TARGET_URL + '/login')
    await page.getByLabel('Email', { exact: true }).fill(fixture.email)
    await page.getByLabel('Password', { exact: true }).fill(fixture.password)
    await page.locator('button[type="submit"]').click()
    await page.waitForURL('**/setup-organization')
    await page.getByLabel('Organization name', { exact: true }).fill('Start Browser Proof')
    await page.locator('#slug').fill('start-browser-proof')
    await page.locator('button[type="submit"]').click()
    await page.waitForURL('**/start-browser-proof')
    await page.getByTestId('org-selector').waitFor()
    const connectionResponse = await page.request.post(TARGET_URL + '/api/connections', {
      headers: { origin: TARGET_URL },
      data: {
        name: 'Start Redis',
        url: fixture.redisUrl,
        prefix: 'start-browser-proof',
        allowSelfSignedCerts: true,
      },
    })
    assert.equal(connectionResponse.status(), 201, await connectionResponse.text())
    const { connection } = await connectionResponse.json()
    const job = await page.request.post(
      `${TARGET_URL}/api/c/${connection.id}/queues/start-proof/jobs`,
      {
        headers: { origin: TARGET_URL },
        data: { name: 'Browser regression job', data: { proof: true } },
      }
    )
    assert.ok(job.ok())
    const { jobId } = await job.json()
    const routes = [
      '',
      '/settings',
      '/settings/appearance',
      '/settings/connections',
      '/settings/authentication',
      '/settings/team',
      '/settings/integrations',
      '/settings/service-accounts',
      '/settings/destinations',
      '/settings/billing',
      '/settings/about',
      `/c/${connection.id}`,
      `/c/${connection.id}/queues/start-proof`,
      `/c/${connection.id}/queues/start-proof/jobs/${jobId}`,
      `/c/${connection.id}/scheduled-jobs`,
      `/c/${connection.id}/workers`,
      `/c/${connection.id}/analytics`,
      `/c/${connection.id}/redis-keys`,
      `/c/${connection.id}/alerts`,
    ]
    for (const route of routes) {
      await page.goto(TARGET_URL + '/start-browser-proof' + route)
      await page.getByTestId('org-selector').waitFor()
      await page.locator('body').filter({ hasNotText: 'Something went wrong!' }).waitFor()
      console.log('PASS deep link', route || '/')
    }
    await page.goto(
      `${TARGET_URL}/start-browser-proof/c/${connection.id}/queues/start-proof/jobs/${jobId}`
    )
    await page.getByText('Browser regression job', { exact: true }).first().waitFor()
    await page.reload()
    await page.getByText('Browser regression job', { exact: true }).first().waitFor()
    await page.screenshot({ path: '/tmp/durabull-start-dashboard.png', fullPage: true })
    const logout = await page.request.post(TARGET_URL + '/api/auth/sign-out', {
      headers: { origin: TARGET_URL },
      data: {},
    })
    assert.ok(logout.ok())
    await page.goto(TARGET_URL + '/')
    await page.getByTestId('login-form').waitFor()
    await page.setViewportSize({ width: 390, height: 844 })
    await page.screenshot({ path: '/tmp/durabull-start-mobile.png', fullPage: true })
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
    await page.emulateMedia({ reducedMotion: 'reduce' })
    for (const route of [
      '/',
      '/docs/',
      '/mcp/',
      '/documentation/',
      '/documentation/getting-started/desktop-apps/',
      '/compare/',
      '/compare/bull-board/',
      '/blog/',
      '/pricing/',
      '/integrations/slack/',
    ]) {
      const response = await page.goto(fixture.marketingOrigin + route)
      assert.ok(response.ok(), route)
      await page.getByRole('heading', { level: 1 }).first().waitFor()
      assert.ok(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
        route
      )
    }
    const notFoundResponse = await page.goto(fixture.marketingOrigin + '/missing-public-route/')
    assert.equal(notFoundResponse.status(), 404)
    await page.getByRole('heading', { name: /isn’t here/i }).waitFor()
    assert.deepEqual(errors, [])
    console.log(
      'PASS Start HTML, hydration, login, organization creation, connection/job, 19 deep links, refresh, logout and mobile; no browser exceptions.'
    )
  } finally {
    await browser.close()
  }
})().catch((e) => {
  console.error(e)
  process.exit(1)
})
