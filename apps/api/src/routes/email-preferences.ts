import { weeklyEmailRepository } from '@durabull/dal'
import { Hono } from 'hono'
import { html } from 'hono/html'
import { readUnsubscribeToken } from '../lib/weekly-email-token'

/**
 * Unsubscribing from the weekly summary without signing in. GET only shows a page, because link
 * scanners and previews open every link; the button and mail programs (RFC 8058) send a POST.
 *
 * Rendered here and not in the dashboard, so that it works without scripts and the token never
 * reaches browser analytics. It is in the query because request logs contain the path.
 */
const emailPreferencesRoutes = new Hono()
  .use('/unsubscribe', async (c, next) => {
    await next()
    c.header('Cache-Control', 'no-store')
    c.header('Referrer-Policy', 'no-referrer')
    c.header('X-Robots-Tag', 'noindex')
    c.header(
      'Content-Security-Policy',
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'"
    )
  })
  .get('/unsubscribe', (c) => {
    if (!readUnsubscribeToken(c.req.query('token'))) return c.html(invalidPage(), 400)
    return c.html(
      page(
        'Stop the weekly summary?',
        html`<p>You will no longer get the weekly summary for any of your organizations. Alert emails and invitations are not affected.</p>
          <form method="post"><button type="submit">Unsubscribe</button></form>`
      )
    )
  })
  .post('/unsubscribe', async (c) => {
    const userId = readUnsubscribeToken(c.req.query('token'))
    if (!userId) return c.html(invalidPage(), 400)
    await weeklyEmailRepository.optOut(userId)
    return c.html(
      page(
        'You are unsubscribed',
        html`<p>You will not get the weekly summary anymore. You can turn it on again in Durabull under Settings, Notifications.</p>`
      )
    )
  })

function invalidPage() {
  return page(
    'This link does not work',
    html`<p>It may be incomplete. Open the link from the email again, or turn the weekly summary off in Durabull under Settings, Notifications.</p>`
  )
}

function page(title: string, content: ReturnType<typeof html>) {
  return html`<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${title} | Durabull</title>
    <style>
      :root { color-scheme: light dark; }
      body { font: 16px/1.5 system-ui, sans-serif; max-width: 30rem; margin: 15vh auto; padding: 0 1.25rem; }
      h1 { font-size: 1.4rem; }
      button { font: inherit; font-weight: 600; padding: 0.6rem 1.2rem; border-radius: 0.4rem; cursor: pointer; }
    </style>
  </head>
  <body>
    <main>
      <h1>${title}</h1>
      ${content}
    </main>
  </body>
</html>`
}

export default emailPreferencesRoutes
