# Durabull on Cloudflare

One command deploys the whole product as one Worker with one small container:

```sh
bun run deploy:cloudflare                       # test deployment on workers.dev
bun run deploy:cloudflare -- --env production   # durabull.io and app.durabull.io
```

| Part | Runs | Source |
| --- | --- | --- |
| Public site, documentation, `/ui/` catalog | Cloudflare's edge, as static files rendered at build time | `apps/web/scripts/build-edge.ts` |
| Dashboard | Cloudflare's edge, as static files | `apps/web` (`vite build`) |
| Request routing | Worker | `apps/web/server/site.ts`, `cloudflare/worker.ts` |
| API, MCP, auth, billing, alerts, background jobs | Container: one executable compiled with `bun compile` | `server/main.ts` |
| Demo Redis, demo workload, demo reseeding | The same container, as separate processes | `server/demo.ts` |

PostgreSQL and customers' Redis servers stay where they are. Nothing in the container
needs to survive: its disk is empty after every restart.

## How it behaves

- **One container, two while deploying.** Two slots take turns. A new release starts in the idle
  one while the old one keeps serving. Once it has run its migrations, answered its health check
  and filled the demo, new requests go to it; the old one finishes the requests it has (up to 30
  seconds) and exits. Only then does the new one take over the background jobs, which must have
  exactly one owner. `cloudflare/rollout.ts` decides, `cloudflare/slot.ts` is one slot.
- **A release that does not become healthy** is discarded after three tries, and the old one keeps
  serving. `deploy:cloudflare` waits for the result and fails in that case. Fix it or go back soon:
  after five minutes Cloudflare gives the new Worker code and settings to the old slot too, so if
  its container has to restart, it uses the old image with the new settings.
- **Going back** with `wrangler rollback` or Cloudflare's dashboard is a rollout as well. It starts
  about a minute later, or up to ten without any traffic, once no request comes from the newer
  version anymore. It does not undo migrations, so those have to work with the previous release.
- **Changing a secret** is a release like any other.
- **Between deployments** the container is checked every minute, and restarted when it exits or
  hangs. Reads that are cut off are repeated, writes never are.
- **Location.** Cloudflare picks a data center when a slot is created and never moves it. The first
  start creates 16 candidates, measures how long each needs to connect to the database, and keeps
  the best two. Each query costs one round trip, so this decides how fast the dashboard feels.
  Which slot serves is remembered by one small object per Cloudflare location, near the visitors,
  because asking the single rollout object could cost 60 ms per request.
- **Outages.** The public site and the dashboard's files do not depend on the container.
  API requests wait up to 30 seconds for it and then get 503.
- **A container that cannot start** is tried three times, then again after a pause that grows from
  five seconds to a minute. Without another release to serve them, requests get 503 at once during a
  pause. If one of the four settings that are always needed is missing, the container is not started
  and the log names the setting.
- **Migrations** run when the container starts. `scripts/build.ts` ships them only up to a
  reviewed ceiling, because Render's image must be able to use the same database until it is
  retired. A new migration fails the build until somebody has reviewed it there.
- **Unknown `/api/*` and `/.well-known/*` addresses** are 404. Render answers them with the
  dashboard's HTML and status 200, which confuses MCP clients that probe those addresses.

## Settings

Plain settings are `vars` in `wrangler.jsonc`. Secrets are entered once per deployment, and
redeploying never removes them:

```sh
cd tooling/unified-app
node scripts/copy-secrets.ts ~/Downloads/render.env                    # test deployment
node scripts/copy-secrets.ts ~/Downloads/render.env --env production
bunx wrangler secret put RESEND_API_KEY --env production   # a single one
```

`copy-secrets.ts` reads the `.env` file that Render's *Environment* page downloads and copies what
belongs here: for the test deployment only what it needs to start, for production everything the
application reads. It prints names, never values, and refuses a file inside this repository, which is
public. Delete the file afterwards.

`cloudflare/env-allowlist.ts` lists every variable that reaches the container. A test fails when
the application reads a variable that is neither listed nor excluded on purpose.

| Needed | Names |
| --- | --- |
| Always, with the same values as before | `DATABASE_URL`, `BETTER_AUTH_SECRET`, `DURABULL_REDIS_URL_ENCRYPTION_KEY`, `DURABULL_SECRET_ENCRYPTION_KEY` |
| In production | the `STRIPE_*` settings, `RESEND_API_KEY`, `EMAIL_FROM`, the Google, GitHub, Slack and Linear credentials, `POSTHOG_KEY` and any other setting Render has |
| For the demo | `DURABULL_DEMO_ACCOUNT_REDIS_CONNECTION_STRING` and `WORKLOAD_REDIS_URL`, both `redis://default:<password>@127.0.0.1:6380` |
| Optional | `DURABULL_CONTAINER_VCPU` (0.5), `DURABULL_CONTAINER_MEMORY_MIB` (512), `DURABULL_CONTAINER_DISK_MB` (2000), `DURABULL_CONTAINER_LOCATION` (`wnam`; where the first start looks for the slots, see above) |

The demo's Redis only listens inside the container and requires a password of at least 24
characters. Members can point a connection at any address, `127.0.0.1` included, so the
password is what keeps them out.

The test deployment's address goes into `tooling/unified-app/.env.local`, which Git ignores, as
`DURABULL_TEST_URL`. The first deployment prints it.

The public pages have their analytics IDs built in. A production deployment stops if
`NEXT_PUBLIC_POSTHOG_KEY` or `NEXT_PUBLIC_GA_MEASUREMENT_ID` is missing; keep them in
the same file. A test deployment leaves them out. `--skip-stage` and `--reuse-web` refuse a build
that was made for the other target.

The documentation on this branch describes code that is not released yet. To deploy only the
public site before the release, build it with the released text, and so without `--skip-stage`:

```sh
docs=$(mktemp -d)
git archive origin/main:apps/docs/content/documentation | tar -x -C "$docs"
export DURABULL_DOCS_DIR="$docs"
```

## Moving the app

`wrangler.jsonc` describes where the move stands, so a plain production deployment is always safe.
Each step changes that file, and `cloudflare/production.test.ts` refuses combinations that would
answer visitors with 503 or run the background jobs twice.

| Step | Route `app.durabull.io/*` | `CONTAINER_FENCED` | `BACKGROUND_ENABLED` | `DEMO_ENABLED` |
| --- | --- | --- | --- | --- |
| Public site only (now) | no | `true` | `false` | `false` |
| App answers here, Render still runs the jobs | yes | remove | `false` | `false` |
| Render's app is suspended | yes | remove | `true` | `true` |

Render's release cannot turn its background jobs off, so the last step waits until it is suspended.

## Cost

Measured with the demo running: 0.017 vCPU on average and 151 MiB of memory. Memory and disk are
billed for as long as the container runs, CPU only while it is used.

| Per month | |
| --- | --- |
| Workers Paid plan | $5.00 |
| Memory, 512 MiB | $3.06 |
| Disk, 2 GB | $0.32 |
| CPU, at the measured load | $0.44 |
| **Total** | **about $9** |

CPU grows with traffic: each additional 0.1 vCPU of constant use costs about $5 a month.

## Watching it

- `bunx wrangler tail --env production`: live log of the Worker and the Durable Object.
- Cloudflare dashboard, *Workers & Pages → durabull-production*: requests, errors and logs. Lines
  that start with `[rollout]` and `[container]` tell what was started or replaced, when and why.
- `https://app.durabull.io/api/health` for an external uptime check.

## Working on it

Needs the Bun and Node.js versions in `.tool-versions`, Docker and OpenSSL.

```sh
bun run build:unified          # static files and the container image
bun run test:unified           # the image against Render's current image, A/B/A/B
bun run --cwd tooling/unified-app test
bun run --cwd tooling/unified-app typecheck
bun run deploy:cloudflare -- --dry-run
```

`test:unified` starts throwaway databases, runs the image that Render serves today and the new
one alternately against them, and checks that sessions, encrypted connections, jobs and alerts
survive every switch. With `bun tooling/unified-app/scripts/local-proof.ts --keep` it stays up
for `bun run --cwd tooling/unified-app test:browser`.

To run the Worker, the Durable Object and the container together, put the settings in
`tooling/unified-app/.dev.vars` and run `bunx wrangler dev` there.

To run everything in one Bun process without Docker:

```sh
bun run build:edge
bun apps/web/server.ts         # site on http://localhost:3000, dashboard on http://127.0.0.1:3000
```

Moving production here, and back, is described in
[`.scratch/cloudflare-start/rollback.md`](../../.scratch/cloudflare-start/rollback.md).
