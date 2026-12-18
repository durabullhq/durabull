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

# Deploy standby worker (no production custom domains, DURABULL_BACKGROUND_ENABLED=false)
bun run deploy:cloudflare

# Explicit production cutover (ONLY after cutover review and Render background handoff)
bun run deploy:cloudflare -- --env production
```

### Cloudflare Resources Created on Deploy

| Resource | Config | Notes |
| --- | --- | --- |
| Worker | `durabull-unified` (standby) / `durabull-production` (`--env production`) | Infrastructure-only proxy + keep-alive cron; zero business logic |
| Durable Object | `DurabullAppContainer` (`DURABULL_APP`, SQLite class migration `v1`) | Singleton `'primary'` container lifecycle coordinator |
| Cloudflare Container | `instance_type: "basic"` (0.25 vCPU, 1 GiB RAM, 4 GB disk), `max_instances: 1`, `rollout_step_percentage: 100`, `rollout_active_grace_period: 15` | Runs `tooling/unified-app/Dockerfile` (`bun apps/web/server.ts` on port 3000) with `enableInternet = true` |
| Cron Trigger | `*/5 * * * *` | Probes `/api/health` every 5 minutes when `DURABULL_BACKGROUND_ENABLED !== 'false'` to keep the singleton awake and auto-recover after deploys/restarts |
| Custom Domains (`--env production` only) | `durabull.io`, `www.durabull.io`, `app.durabull.io` | Not attached by default; Render keeps serving production until cutover approval |

### Secrets Management

Never commit secrets to `wrangler.jsonc`. Provision runtime secrets onto the target Worker via `wrangler secret put` (reusing Durabull's existing Cloudflare profile):

- Required: `DATABASE_URL`, `BETTER_AUTH_SECRET`, `DURABULL_REDIS_URL_ENCRYPTION_KEY`, `DURABULL_SECRET_ENCRYPTION_KEY`
- Optional / Cloud integrations (as configured on Render): `DATABASE_MIGRATION_URL`, `RESEND_API_KEY`, `EMAIL_FROM`, `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`, `GITHUB_OAUTH_CLIENT_ID`, `GITHUB_OAUTH_CLIENT_SECRET`, `STRIPE_API_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PORTAL_CONFIGURATION_ID`, `STRIPE_PAYMENT_METHOD_CONFIGURATION_ID`, `STRIPE_PRICE_*`, `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET`, `SLACK_SIGNING_SECRET`, `SLACK_APP_ID`, `LINEAR_OAUTH_CLIENT_ID`, `LINEAR_OAUTH_CLIENT_SECRET`, `POSTHOG_KEY`, `POSTHOG_HOST`, `DURABULL_TELEMETRY_*`, `DURABULL_BILLING_*`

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

1. **Dashboard-only fallback (no container redeploy):** set `DURABULL_WEB_RUNTIME=spa` to serve the legacy SPA dashboard while keeping public SSR on Start.
2. **Full cloud rollback to Render:** set `DURABULL_BACKGROUND_ENABLED=false` (or stop the Cloudflare Worker routes/crons), restore DNS to Render, resume Render's app/background loops, verify `/api/health`, login, API/MCP, and alert recovery. Do not restore a stale DB snapshot as an application rollback.
3. **Standby cleanup (if removing a test/standby Worker):** `bunx wrangler delete --config tooling/unified-app/wrangler.jsonc` removes the standby Worker and its Durable Object/Container app without touching Render or production DNS.
