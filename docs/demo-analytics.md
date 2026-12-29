# Demo analytics

Does the demo (`docs/adr/0004-demo-accounts.md`) lead to signups, and is the live one worth maintaining?
Event names live in `packages/analytics/src/events.ts`, the server side in `apps/api/src/demo/analytics.ts`
and the browser side in `packages/analytics/src/demo.ts`.

## Identity

One person has to stay one person from the public site through the demo to the signup.

- The site, the demo hostname and the app share PostHog's cookie on the parent domain, so all three see
  the same anonymous id. The server reads it when a visit starts and uses it for its own events.
- A visitor only borrows the user and organization of a demo account. `identifyUser` and
  `identifyOrganization` ignore those ids, and leaving the demo does not reset the visitor's.
- PostHog credits what somebody did anonymously to their person once they sign up and are identified.
- The id in the cookie is whatever the browser says. It is only good for statistics, is kept in memory
  for the length of the visit, and decides nothing.

Everything goes to the PostHog project of the site and the app (`POSTHOG_KEY`). Durabull's separate
telemetry stream gets nothing from the demo. The demo hostname itself has no way to PostHog: the page
reports through `/ingest` of the app.

## Customers' numbers stay as they are

The live demo is the dashboard of customers and reports the same events. On the demo hostname they
become one event, `demo_action`, whose property of the same name says which it was. `surface` is `demo`,
and `deployment`, `distribution` and the organization are left out. So an insight about, say,
`queue_paused` or Cloud users (`docs/telemetry-dimensions.md`) never contains a visitor.

Never sent: anything a visitor typed, names of queues or jobs in product events, ids of the demo account
in product events, and the agent token. Pages are counted by route, and
the addresses in PostHog's own fields are reduced to it. PostHog's recordings, its events about clicks and the
messages of errors are left out, because they can quote what was typed. Whatever is not on the list in
`packages/analytics/src/demo.ts` is not sent.

## Events

| Event | From | When | Properties |
| --- | --- | --- | --- |
| `demo_opened` | Browser | A button that opens a demo was clicked | `demo_kind` (`live`, `browser`), `demo_placement` (`hero` on the site, `no_connection` or `onboarding` in the app) |
| `demo_visit_started` | Server | A live account was lent | `demo_entry` (`site`, `demo_page`, `restart`), `demo_accounts_in_use`, `demo_linked` |
| `demo_visit_refused` | Server | Somebody got the browser demo instead | `demo_reason` (`full`, `same_address`, `too_often`, `pressure`, `busy`, `unavailable`, `failed`), and as above |
| `demo_visit_ended` | Server | The account was deleted | `demo_reason` (`left`, `restart`, `idle`, `time`, ...: `EndReason` in `accounts.ts`), `demo_engaged_minutes`, `demo_changes`, `demo_agent` (`none`, `offered`, `used`) |
| `demo_action` | Browser | Any product event in a live demo | `demo_action`, and the coarse ones of that event |
| `$pageview` with `surface = demo` | Browser | A page of a live demo | `path` |
| `demo_signup_clicked` | Browser | "Create a free account" in a live demo | `demo_placement` (`banner`, `start`, `ended`) |
| `user_created` | Server | An account exists, by email, Google or GitHub | `auth_method` |
| `connection_created` | Browser | A customer connected a Redis | `success` |
| `user_checkout_completed` | Server | Somebody came back from Checkout and had paid | `plan`, `billing_interval`, `trial` |

- Count signups with `user_created`. `user_signed_up` is sent by the form, and with Google and GitHub
  that is the click, before an account exists.
- `demo_engaged_minutes` ends with the last sign of somebody being there, not with the visit, which goes
  on for 30 idle minutes. The page reports such a sign once a minute at most, so it can be a minute short.
- `demo_changes` counts changes in the dashboard that worked, not those of an agent, which `demo_agent` tells. `demo_action` also has those that did not, with
  `success = false`.
- `demo_linked = false` is a visit without a PostHog cookie. It counts as a visit but cannot be linked
  to a signup.
- The demo in the browser (`/~demo`) sends nothing. Only the click that opens it is known.
- Anybody can cause server events, and events cost money. Each server sends at most 300 about visits
  and 100 about refusals at once, and as many per hour after that.

## Dashboard

`tooling/scripts/posthog-demo-dashboard.ts` defines the dashboard "Demo to signup" and creates it, or
updates it after a change:

```bash
POSTHOG_PERSONAL_API_KEY=... bun posthog:demo-dashboard --check   # runs every query, changes nothing
POSTHOG_PERSONAL_API_KEY=... bun posthog:demo-dashboard
```

The personal API key needs the scopes `project:read`, `query:read`, `dashboard:write` and
`insight:write`. With a key that is limited to one project, add `--project <id>`. The script asks
durabull.io which project it reports to and refuses to touch any other, because a personal key reaches
every organization its owner belongs to.

## How to read it

- People who try a demo were more interested to begin with, so they would sign up more often even if
  the demo did nothing. "Demo against no demo" therefore flatters the demo.
- **Live against browser demo** is the comparison that tells whether the live one is worth it. Both are
  behind the same button. While live accounts are switched on, the browser demo is what people get who
  were turned away (`demo_visit_refused`, which the dashboard counts as such); before that, it is what everybody gets. That time is the baseline.
- **Signup rate by time spent in the demo** should rise if the demo itself convinces people.
- Proof would be an experiment: show the live demo to one half of the visitors at random and the
  browser demo to the other.
- Wait for enough signups. With fewer than about 100 visitors in a row of the table, a few signups more
  or less change its rate completely.
