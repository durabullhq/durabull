# Unified Full-Stack Application & Cloudflare Deployment

`apps/web/server.ts` runs **one Bun process** serving:
- Public marketing and documentation SSR via TanStack Start (`durabull.io`, `www.durabull.io`, `localhost`)
- Interactive dashboard UI and native Hono/BullMQ/MCP/Better Auth backend (`app.durabull.io`, `127.0.0.1`)
- Generated public SEO/LLM/search assets (`/robots.txt`, `/sitemap.xml`, `/llms.txt`, `/llms-full.txt`, `/api/search`, `/search-index.json`, `/mcp-app.html`, `/images/editorial/*`) and the Storybook UI catalog at `/ui/`

There is no Next.js server, no separate docs deployment, and no separate Workers business-logic API. Native Bun preserves Redis/BullMQ TLS behavior including opt-in self-signed certificates (`allowSelfSignedCerts: true`), which failed under earlier native Cloudflare Workers testing.

## Local Build & Verification

Requirements: Bun 1.3.5, Node.js >= 22.19.0 for Wrangler (verified with 22.22.3), Docker, and OpenSSL.
From the repository root:

```sh
bun install --frozen-lockfile
bun run build:unified
bun run test:unified
```

- `bun run build:unified` builds both `apps/web/dist` (retained SPA for Render rollback, Electron desktop, and self-hosted deployments) and `apps/web/dist-start` (TanStack Start SSR + marketing public assets + `/ui/`), stages rollback-compatible migrations, and builds the `linux/amd64` Docker image `durabull-unified:review`.
- `bun run test:unified` spins up isolated, disposable Docker PostgreSQL 18 and Redis 8 (with self-signed TLS), runs exact Render baseline ↔ unified candidate A → B → A → B rollback checks, verifies sessions, encrypted connections, BullMQ jobs, background alert monitoring, restart recovery, public SEO/search/`/ui/`/404 parity, and cleans up all containers and networks afterward. Never point this script at production databases or queues.

### Interactive Browser Proof

```sh
# Terminal 1 (keep disposable fixture running until SIGTERM)
bun tooling/unified-app/scripts/local-proof.ts --keep

# Terminal 2
cd apps/web && bun x playwright install chromium && cd ../..
bun run --cwd tooling/unified-app test:browser
```

Stop Terminal 1 with `SIGTERM` afterward so cleanup removes `/tmp/durabull-unified-fixture.json` and all disposable containers.

### Direct Local Run

```sh
bun run build:start
bun apps/web/server.ts
```

Public pages use `http://localhost:3000`; dashboard/API use `http://127.0.0.1:3000`.

## One-Command Cloudflare Deployment

Cloudflare deployment uses a minimal infrastructure-only Worker + Durable Object Container wrapper (`tooling/unified-app/cloudflare/worker.ts` and `tooling/unified-app/wrangler.jsonc`) managed by one command:

```sh
# Validate staging + Docker build + Wrangler bundle locally (no live Cloudflare mutations)
bun run deploy:cloudflare -- --dry-run

- `bun run deploy:cloudflare`: deploys standalone Beta / standby (`durabull-unified`, `DURABULL_BACKGROUND_ENABLED=false`, `DURABULL_BILLING_ENABLED=false`, `APP_BASE_URL=https://app-beta.durabull.io`, custom-domain routes commented until approved)
- `bun run deploy:cloudflare -- --env production`: explicit production cutover (`durabull-production`, `DURABULL_BACKGROUND_ENABLED=true`, `DURABULL_BILLING_ENABLED=true`, custom domains `durabull.io`, `www.durabull.io`, `app.durabull.io`)

Note: `workers.dev` cannot exercise full Better Auth, OAuth callbacks, or MCP host/origin validation when `APP_BASE_URL` is `https://app-beta.durabull.io`. For interactive Beta verification, uncomment the Beta custom-domain routes (`beta.durabull.io` and `app-beta.durabull.io`) after explicit DNS approval and register Beta OAuth callback URLs independently of production. Slack install and Stripe webhook callbacks remain on `app.durabull.io` (Render) until cutover; MCP OAuth tokens issued on Beta carry the `app-beta.durabull.io` resource audience.
```

### Cloudflare Resources Created on Deploy

| Resource | Config | Notes |
| --- | --- | --- |
| Worker | `durabull-unified` (standby) / `durabull-production` (`--env production`) | Infrastructure-only proxy + keep-alive cron; zero business logic |
| Durable Object | `DurabullAppContainer` (`DURABULL_APP`, SQLite class migration `v1`) | Singleton `'primary'` container lifecycle coordinator |
| Cloudflare Container | `instance_type: "basic"` (0.25 vCPU, 1 GiB RAM, 4 GB disk), `max_instances: 1`, `rollout_step_percentage: 100`, `rollout_active_grace_period: 15` | Runs `tooling/unified-app/Dockerfile` (`bun apps/web/server.ts` on port 3000) with `enableInternet = true` |
| Cron Trigger | `*/5 * * * *` | Probes `/api/health` every 5 minutes when `DURABULL_BACKGROUND_ENABLED !== 'false'` to keep the singleton awake and auto-recover after deploys/restarts |
| Custom Domains | Commented Beta routes (`beta.durabull.io`, `app-beta.durabull.io`); `--env production` attaches `durabull.io`, `www.durabull.io`, `app.durabull.io` | Beta routes stay commented until explicit DNS approval; Render keeps serving production until cutover approval |

### Secrets Management

Never commit secrets to `wrangler.jsonc`. Provision runtime secrets onto the target Worker via `wrangler secret put` with explicit `--config` and `--env` flags (reusing Durabull's existing Cloudflare profile):

```sh
# Standby / Beta worker (durabull-unified)
./tooling/unified-app/node_modules/.bin/wrangler secret put DATABASE_URL --config tooling/unified-app/wrangler.jsonc --env=""

# Production worker (durabull-production)
./tooling/unified-app/node_modules/.bin/wrangler secret put DATABASE_URL --config tooling/unified-app/wrangler.jsonc --env production
```

- Required on both standby and production: `DATABASE_URL`, `BETTER_AUTH_SECRET`, `DURABULL_REDIS_URL_ENCRYPTION_KEY`, `DURABULL_SECRET_ENCRYPTION_KEY` (the encryption keys **must** match Render's keys; the server verifies Redis URL key parity on boot and fails closed if mismatched).
- Required on `--env production` (`DURABULL_BILLING_ENABLED=true`): Stripe secrets (`STRIPE_API_KEY` or `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_TEAM_MONTHLY`, `STRIPE_PRICE_TEAM_ANNUAL`, `STRIPE_PRICE_BUSINESS_MONTHLY`, `STRIPE_PRICE_BUSINESS_ANNUAL`, plus optional portal/payment-method IDs). Standby keeps `DURABULL_BILLING_ENABLED=false` so Beta makes zero billing writes against the shared PostgreSQL database.
- Optional / Cloud integrations (as configured on Render): `DATABASE_MIGRATION_URL`, `RESEND_API_KEY`, `EMAIL_FROM`, `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`, `GITHUB_OAUTH_CLIENT_ID`, `GITHUB_OAUTH_CLIENT_SECRET`, `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET`, `SLACK_SIGNING_SECRET`, `SLACK_APP_ID`, `LINEAR_OAUTH_CLIENT_ID`, `LINEAR_OAUTH_CLIENT_SECRET`, `POSTHOG_KEY`, `POSTHOG_HOST`, `DURABULL_TELEMETRY_*`
- Build-time marketing environment variables (passed to `bun run build:start` / `bun run build:unified`, never loaded from repo-root `.env` `APP_BASE_URL`): `NEXT_PUBLIC_SITE_URL` (default `https://durabull.io`), `NEXT_PUBLIC_WEB_APP_URL` (default `https://app.durabull.io`), `NEXT_PUBLIC_POSTHOG_KEY`, `NEXT_PUBLIC_GA_MEASUREMENT_ID`.

The container always requires external PostgreSQL (`DURABULL_REQUIRE_DATABASE=1`); ephemeral container disk is never used for application data.

## Always-On Runtime & External Dependencies

Because production runs continuous background alert monitoring, Redis health cleanup, and billing lifecycle loops, the production container runs always-on (kept awake by the `*/5 * * * *` cron health probe when `DURABULL_BACKGROUND_ENABLED=true`) rather than scaling to zero.

- **Container sizing:** `instance_type: "basic"` (0.25 vCPU, 1 GiB RAM, 4 GB disk, `max_instances: 1`). Monitor container RSS memory in production before changing instance sizes.
- **External PostgreSQL:** required (`DURABULL_REQUIRE_DATABASE=1`); ephemeral container disk is never used for application data.
- **Customer Redis / BullMQ:** hosted by customers; Durabull connects outbound over TCP/TLS (`enableInternet = true`).
- **Optional third-party integrations:** Stripe, Resend, PostHog, and GitHub/Google/Slack/Linear OAuth apps (configured via secrets).

## Rollback-Compatible Schema & Procedure

The unified Docker image packages migrations only through `20261112140000_slack_install_time_and_refresh_generation` via `DURABULL_MIGRATIONS_DIR`. Destructive migration `20261124120000_remove_beta_transition` is deferred and **not marked applied** while the existing Render image remains a rollback target.

See [`.scratch/cloudflare-start/rollback.md`](../../.scratch/cloudflare-start/rollback.md) for the complete cutover and rollback procedure.

### Quick Rollback Options

Because `@cloudflare/containers` injects `envVars` only when a container starts, changing vars or removing routes/crons alone does **not** stop an already-running production container. Always verify the container instance is terminated before resuming Render background loops:

1. **Dashboard-only fallback (requires container replacement):** deploy with `DURABULL_WEB_RUNTIME=spa` and verify the container instance restarts with the new environment so the legacy SPA dashboard is served while public SSR stays on Start.
2. **Full cloud rollback to Render:**
   1. Fence and stop the Cloudflare production container by deploying `--env production` with `DURABULL_CONTAINER_FENCED=true` and `DURABULL_BACKGROUND_ENABLED=false`, then trigger a single request/cron probe so the Durable Object executes `stopForRollback()` (`SIGTERM` → monitor deadline → `destroy()`).
   2. Verify zero active container instances before resuming Render:
      ```sh
      ./tooling/unified-app/node_modules/.bin/wrangler containers list --json
      ./tooling/unified-app/node_modules/.bin/wrangler containers instances "$APPLICATION_ID" --json
      ```
   3. Restore DNS for `durabull.io`, `www.durabull.io`, and `app.durabull.io` to Render and resume Render's pinned app image and static docs site.
   4. Verify `/api/health`, login, API/MCP, and alert recovery. Do not restore a stale DB snapshot as an application rollback.
3. **Standby cleanup (if removing a test/standby Worker):** `./tooling/unified-app/node_modules/.bin/wrangler delete --config tooling/unified-app/wrangler.jsonc --env=""` removes the standby Worker and its Durable Object/Container app without touching Render or production DNS.
