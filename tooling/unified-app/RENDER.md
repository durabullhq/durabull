# Durabull on Render

One web service with one container runs everything: the public site, the dashboard, the API, MCP and
the background jobs. PostgreSQL and customers' Redis servers stay where they are. There is no cron
job, no worker and no Key Value instance. The demo accounts run in the same container, see
"Demo accounts".

The image is one executable, compiled ahead of time with Bun 1.5 (`server/main.ts`), next to static
files that are compressed when the image is built. Its base has no shell and no package manager.

## Settings of the service

These live in Render's dashboard, because an image service keeps them there. Nothing in this
repository changes them.

| Setting | Value |
| --- | --- |
| Compute plan | 0.5 CPU, 512 MB |
| Image URL | `ghcr.io/durabullhq/durabull:cloud` |
| Health check path | `/api/health` |
| Shutdown delay | 30 seconds, Render's default |
| Instances | 1 |
| Persistent disk | None. A disk would make every deploy an outage |

Environment variables stay as they were. The image brings its own values for `DURABULL_CLOUD`,
`DURABULL_PUBLIC_DIR`, `DURABULL_MARKETING_HOSTS`, `DURABULL_MIGRATIONS_DIR`,
`DURABULL_BACKGROUND_LEASE` and `DURABULL_SHUTDOWN_DRAIN_MS`, so none of those may be set in the
dashboard: a value there wins. `DURABULL_CLOUD` was never set at Render before. It gives every visitor
a rate limit of their own instead of one for all, stops a start with the wrong encryption keys, and
refuses Redis connections to private addresses, which would lead into Render's own network.
`DURABULL_BACKGROUND_ENABLED=false` turns the jobs off.

`DURABULL_OUTBOUND_IPS` holds the ranges from **Connect → Outbound**, separated by commas. Customers see
them beside the connection URL field and copy them into their firewall. Update it when Render
announces new ranges or the service moves to another region; unset, the field shows nothing.

The public site asks the service for its analytics settings when a page opens, at `/api/site-config`.
`POSTHOG_KEY` is the one the dashboard uses, and `GA_MEASUREMENT_ID` turns on Google Analytics. Without
them nothing is loaded. Neither is part of the image, and both only count visits to `durabull.io`.

The plan cannot be changed while the service is suspended. A resume starts the image from the table.

## Domains

DNS is at Cloudflare, with the proxy on for all names.

| Name | Where it goes |
| --- | --- |
| `app.durabull.io` | `CNAME` to the service |
| `durabull.io` | `CNAME` to the service |
| `demo.durabull.io` | `CNAME` to the service. Only needed for the demo accounts |
| `www.durabull.io` | Cloudflare's redirect rule "www to durabull.io", a 301 that keeps path and parameters |

- The proxy caches the files with a hash in their name, which saves bandwidth at Render. Pages and
  API answers are never cached.
- Render can only verify a name while its proxy is off. Turn it on again once Render shows
  **Verified** and **Certificate Issued**. Visitors notice neither.
- Render's plan includes two names. That is why `www` is not one of them. A third, which the demo
  accounts need, costs $0.25 a month.

## Deploying

A merge to `main` runs `.github/workflows/ci.yml`:

1. `render-image` builds the image and runs it the way Render does: health check, both surfaces,
   compression, a demo account, then a deploy with two releases side by side.
2. `render-release` waits for every other check, publishes that same image as `cloud-<commit>`,
   skips it if `main` has moved on, and asks Render to deploy exactly this digest.
3. It then waits until `app.durabull.io` answers with the new commit three times in a row and moves
   the tag `cloud`, which Render uses after a restart or a change of settings.

Two things on GitHub control step 2, both set for the repository and not for an environment: the
secret `CLOUD_DEPLOY_HOOK_URL` and the variable `RENDER_DEPLOY`. Unless the variable is `on`, images
are published but not deployed. The job runs in the environment `production`, which only accepts
`main`. A secret of the same name there would win over the repository's.

Releases of the self-hosted image (`v*` tags) no longer touch the service.

## Going back

Run the workflow **Redeploy an Earlier Release** with the full hash of a commit that was live
before. It takes the image that is already published, so nothing is rebuilt. **Rollback** in Render's
dashboard works too, but the next restart by a change of settings uses the tag `cloud` again.

**Before rolling back to a release without the viewer role**, check whether anybody has it. Such a
release treats viewers as members: they could retry, remove and purge jobs.

```sql
SELECT count(*) FROM member WHERE role LIKE '%viewer%';
SELECT count(*) FROM invitation WHERE status = 'pending' AND role LIKE '%viewer%';
```

If either is above zero, ask the owners of those organizations first, or fix forward instead.

Neither undoes a database migration. `scripts/build.ts` therefore ships migrations only up to a
reviewed ceiling, and a new one fails the build until somebody has checked that the previous release
still works with it.

## Who runs the background jobs

Render runs the old and the new release at the same time during every deploy. The jobs must run
once, so a row in PostgreSQL (`background_lease`) says who owns them:

| Time | Old release | New release |
| --- | --- | --- |
| 0 s | Owns the jobs, renews its lease every 20 s | Starts, asks for the lease every 5 s |
| Healthy | Gets no new requests | Serves requests, still waits for the lease |
| +60 s | `SIGTERM`: starts nothing new, gives back what it has not sent, finishes the rest for up to 20 s | Waits |
| up to +80 s | Gives the lease back and exits | Takes over within 5 s |
| +90 s | Would be killed by Render | |

- **Crash.** The lease ends 60 seconds after its last renewal. The restarted process takes over then.
- **Slow or broken release.** It never gets the lease while the old release renews it, no matter how
  long it takes. A fixed start delay could not promise that.
- **Frozen process.** It loses the lease like a crashed one. When it wakes up, the database refuses
  its new claims, because each claim carries the number of the lease it was made under.
- **Clocks.** Only the database's clock counts.

What a lease cannot do:

- A message the provider has accepted, but that was not recorded before a crash, is sent again.
  Webhooks carry an `Idempotency-Key`, so their receivers can tell. Email, Slack and Linear cannot.
- A delivery that was claimed but not sent before a crash waits ten minutes, a Stripe event five.
- Versions without the lease (1.49.0 and older) do not take part. Turn their jobs off first.

## Demo accounts

Off unless `DURABULL_DEMO_HOST` is set in the dashboard. Visitors of the public site then get a real
account on made-up jobs for up to two hours. `docs/adr/0004-demo-accounts.md` says how they are kept
apart from customers.

To switch them on, in this order:

1. Wait until a release that knows them is live, and set nothing before. During a deploy the older
   release still sends the alerts, and one that does not know demo accounts would send theirs too.
2. Add `demo.durabull.io` to the service at Render, and a `CNAME` at Cloudflare with the proxy off.
3. Turn the proxy on once Render shows **Verified** and **Certificate Issued**. The limit
   of three accounts per address relies on what the proxy says about the sender. Whoever gets around it
   can take all accounts. Other visitors then get the demo in the browser, and customers notice nothing.
4. Set `DURABULL_DEMO_HOST=demo.durabull.io` and `DURABULL_DEMO_MEMORY_MB=512`. The button on the
   landing page follows by itself. Until then it opens the demo that runs in the browser.

| Variable | Meaning |
| --- | --- |
| `DURABULL_DEMO_HOST` | The hostname. **Removing it is the off switch**: the service restarts without the store and without the routes |
| `DURABULL_DEMO_MEMORY_MB` | What the plan allows. Change it together with the plan |
| `DURABULL_DEMO_ACCOUNTS` | Visitors at a time, 10 if it is not set, 20 at most |

- The server starts the KV store itself, as a second process. If that fails, the log says
  `[demo] Demo accounts are off`, visitors get the demo in the browser, and customers notice nothing.
- Every visit writes two lines, `[demo] A visit began` and `[demo] A visit of … min ended`, with the
  memory in use. The reason `pressure` means that the server ended all visits to protect customers. If
  that repeats, lower `DURABULL_DEMO_ACCOUNTS`.
- With ten visitors the container used 240 MB at most, instead of 103 MB, in a test
  without customers.
- A deploy ends all visits.
- Before going back to a release from before the demo accounts, remove `DURABULL_DEMO_HOST` and let the
  service restart once. That deletes all demo accounts. An older release does not know them and would
  treat their alerts like those of a customer, and send them. If the server crashed, some can be left.
  This counts them, and has to say 0 before you go back:

  ```sql
  SELECT count(*) FROM organization WHERE id LIKE 'durabull-demo-%';
  ```

  If it does not, delete them. Customers never have such an id:

  ```sql
  BEGIN;
  DELETE FROM mcp_audit_event WHERE organization_id LIKE 'durabull-demo-%';
  DELETE FROM "user" WHERE id LIKE 'durabull-demo-%';
  DELETE FROM organization WHERE id LIKE 'durabull-demo-%';
  COMMIT;
  ```

## Private Redis connectors

Off unless `DURABULL_CONNECTOR_ENABLED` is set in the dashboard: to a list of organization ids separated
by commas, or to `true` for everybody. Any other word stops the start. Begin with one organization, then a
few. Do not set it before the earlier steps of `docs/launch/private-redis-connector/README.md` are done: the
app shows a command that downloads the connector, which is not published yet.

- Connectors hold a WebSocket to `app.durabull.io`. Cloudflare and Render pass it without a setting.
  Cloudflare ends sockets that are silent for 100 seconds; Durabull pings after about 56.
- During a deploy a connector connects to both releases, so the jobs of the old one keep their
  tunnel. The old release tells connectors to leave when it gets `SIGTERM`.
- An idle connector costs about 10 KB of memory. At most 400 are accepted and 96 connections to Redis are open
  through them at a time, which 512 MB carry even under attack. All data in transit is limited to 8 MB of commands
  and 24 MB of replies, which take several times as much memory. Replies are read at 32 MB per second for all
  connectors together, and those above 1 MB one at a time. Under attack the container reached 343 MB,
  from 31 MB at rest. Before switching this on, see "Before the first trial" in
  `docs/launch/private-redis-connector/README.md`.
- A line `[redis] <method> <route> (<connection id>): Error: Connection is closed.` with a stack is a private
  connection whose Redis usually went away. If it repeats for a Redis that is up, look at the stack: Durabull may use a client it has closed.
- The log line `[connector] No room: refused …`, at most one a minute, means that this server is too small. How
  many customers fit is in `docs/launch/private-redis-connector/README.md`.
- Setting the variable to `false` ends all sockets at the next start. Connections, tokens and alert
  rules stay, and those connections are shown as unreachable.

## Watching it

- Memory should level off. The old version started at about 290 MB, grew by about 500 MB a day and
  was killed at 2 GB every three to four days. That was a leak: Bun 1.3 kept every analytics context
  and through it each MCP request. `mcp-analytics.test.ts` fails if requests stay in memory again.
- Each queue that is polled or opened in the dashboard costs 35 to 105 KB, until nobody has used it for
  five minutes. A few thousand monitored queues are what would call for the next plan, not traffic.
- The Billing page splits outbound bandwidth into HTTP responses and service-initiated traffic. The
  second part is what the jobs send to PostgreSQL and to customers' Redis servers.
