# Rollback contract & cutover checklist

Render continues serving production throughout this unification PR. Do not
change Render's build command, custom domains, secrets, or running background loops until
cutover is explicitly reviewed and approved.

## Pre-Merge Render Protection (Required Before Merging to `main`)

Merging this unification PR removes `apps/docs/` and `build:docs` from `main`, while
`docker-publish.yml` still packages the full migration directory (including
`20261124120000_remove_beta_transition`). Before merging to `main` while Render remains the
production or rollback target:

1. **Pin Render's static marketing/docs site** to the current production baseline commit and
   disable auto-deploy from `main` so Render retains a working static docs deployment during
   coexistence and rollback.
2. **Pin Render's application service** to its current verified release image/version and pause
   any automated deploy hook (`CLOUD_DEPLOY_HOOK_URL` in `.github/workflows/docker-publish.yml`)
   so an incompatible release cannot auto-deploy to Render and apply the deferred destructive
   migration during the rollback window.

Record Render's exact deployed app image tag/version and static docs commit immediately before
standby deployment and again before cutover.

## Rollback-Compatible Database Schema

The unified Docker image packages migrations only through
`20261112140000_slack_install_time_and_refresh_generation`, selected via
`DURABULL_MIGRATIONS_DIR=/app/tooling/unified-app/migrations-compatible`. The next repository
migration (`20261124120000_remove_beta_transition`) drops columns (`migration_grant_expires_at`,
etc.) that the retained Render image still reads.

- **Do not** run the full default migration directory on production during the rollback window.
- **Do not** edit historical SQL or mark `20261124120000_remove_beta_transition` as applied.
- **Only** retire Render and apply destructive migrations after an explicit rollback-window
  closure decision.

## Shared-Database Coexistence & Pre-Cutover Go/No-Go Gates

Local Docker verification cannot prove cloud networking, live third-party callbacks, or
production resource utilization.

### Standby / Beta (`durabull-unified`) Coexistence Gates

Standby runs with `DURABULL_BACKGROUND_ENABLED=false` and `DURABULL_BILLING_ENABLED=false`, so
it skips `syncStoredEnforcement()`, background timers, and all billing DB/Stripe writes while
Render continues serving production. Before booting standby against the shared production DB:

1. **Migration ceiling check**: Confirm the latest entry in `__drizzle_migrations` matches
   `20261112140000` (so standby startup migrations are a verified no-op).
2. **Encryption-key parity**: Provision the **exact same** `DURABULL_REDIS_URL_ENCRYPTION_KEY`
   and `DURABULL_SECRET_ENCRYPTION_KEY` as Render. Cloud startup runs both
   `redisConnectionRepository.verifyEncryptionKeyParity()` and
   `verifySecretEncryptionKeyParity()`, failing closed if a sample connection or secret row
   cannot be decrypted.
3. **Beta topology**: Default standby targets `https://app-beta.durabull.io` and
   `beta.durabull.io` (custom-domain routes stay commented in `wrangler.jsonc` until explicit DNS
   approval). Non-canonical marketing hosts emit `X-Robots-Tag: noindex, nofollow` and suppress
   GA/PostHog beacons. `workers.dev` cannot validate Better Auth or MCP origin checks; use
   approved Beta custom domains with independent OAuth callbacks when testing auth flows.

### Production Cutover (`--env production`) Go/No-Go Gates (Requires Explicit Approval)

Before running `bun run deploy:cloudflare -- --env production`:

1. **Repository signature rule**: `main` enforces `required_signatures`. Ensure commits are
   signed with a GitHub-registered SSH/GPG signing key before merging to `main` — do not weaken
   repository rules.
2. **Billing coexistence SQL & config gates**:
   - Record Render's current `DURABULL_BILLING_ENFORCEMENT` value. If it is not `'on'`, cutting
     over to `env.production` (`DURABULL_BILLING_ENABLED=true`) activates plan enforcement and
     requires explicit product sign-off.
   - Run and verify this returns `0`:
     ```sql
     SELECT count(*) FROM organization_entitlement WHERE migration_grant_expires_at > now();
     ```
   - Inspect and review:
     ```sql
     SELECT count(*) FROM organization_entitlement WHERE enforced = false;
     ```
     (HEAD re-enforces unenforced rows on first request when `DURABULL_BILLING_ENABLED=true`.)
3. **Cloudflare secrets**: Provision all required secrets on `durabull-production` via
   `wrangler secret put --config tooling/unified-app/wrangler.jsonc --env production`
   (`DATABASE_URL`, `BETTER_AUTH_SECRET`, `DURABULL_REDIS_URL_ENCRYPTION_KEY`,
   `DURABULL_SECRET_ENCRYPTION_KEY`, full Stripe secret/price set, plus OAuth, Slack, Linear,
   Resend, PostHog, and telemetry secrets matching Render).
4. **Build-time public vars**: Supply production `NEXT_PUBLIC_POSTHOG_KEY` and
   `NEXT_PUBLIC_GA_MEASUREMENT_ID` (with `NEXT_PUBLIC_SITE_URL=https://durabull.io` and
   `NEXT_PUBLIC_WEB_APP_URL=https://app.durabull.io`) when building the production image.
5. **Database reachability**: Verify the Cloudflare Container can reach production PostgreSQL
   (firewall/IP allowlist, TLS mode, pooler vs `DATABASE_MIGRATION_URL`) and confirm backup
   policy + point-in-time recovery.
6. **Live provider callbacks & webhooks**: Verify OAuth redirects (Google, GitHub, Slack,
   Linear, MCP OAuth), Stripe webhook delivery & raw-body signature verification, Slack Events
   API & interactivity signatures, and outbound Redis/BullMQ TLS (including self-signed certs).
7. **Authoritative DNS capture & CNAME conflict check**: Record current DNS records, TTLs, and
   proxy flags for `durabull.io`, `www.durabull.io`, and `app.durabull.io`, plus reversible DNS
   commands. Cloudflare Custom Domains fail if conflicting CNAME records already exist — remove
   conflicting Render CNAMEs in the cutover window before attaching production custom domains.
8. **Single background-loop owner**: The retained Render image lacks
   `DURABULL_BACKGROUND_ENABLED`, so setting an env var on Render will not stop its loops.
   Keep Cloudflare in standby until the cutover window, suspend Render's app service once when
   flipping Cloudflare to `--env production`, and note that container rollouts can briefly
   overlap old/new instances (`rollout_active_grace_period: 15`).
9. **Observation & rollback triggers**: Define post-cutover health gates (`/api/health`, login,
   org/connection/job ops, `/mcp`, public SSR + `/ui/`, alert monitor firing, and container
   CPU/memory latency within `basic` instance limits).

## Rollback Procedures

> **Important:** `@cloudflare/containers` injects `envVars` only when a container starts.
> Changing Wrangler vars or removing routes/cron alone does **not** terminate an already-running
> production container because `onActivityExpired()` renews activity while `DURABULL_BACKGROUND_ENABLED=true`.

### Frontend-only fallback
Deploy with `DURABULL_WEB_RUNTIME=spa`, replace/restart the container instance so the new
environment takes effect, and confirm the legacy dashboard SPA serves while public SSR stays on
Start.

### Full rollback to Render
1. **Fence and terminate the Cloudflare production container** before resuming Render:
   - Deploy `durabull-production` with `DURABULL_CONTAINER_FENCED=true` and
     `DURABULL_BACKGROUND_ENABLED=false` (stopping incoming traffic, scheduled wake-ups, and
     triggering `stopForRollback()`: `SIGTERM` → monitor deadline → `destroy()`).
   - Independently verify zero running container instances:
     ```sh
     ./tooling/unified-app/node_modules/.bin/wrangler containers list --json
     ./tooling/unified-app/node_modules/.bin/wrangler containers instances "$APPLICATION_ID" --json
     ```
   - Do **not** resume Render background loops until the Cloudflare instance is confirmed stopped.
2. Restore DNS for `durabull.io`, `www.durabull.io`, and `app.durabull.io` to Render.
3. Resume Render's pinned app image and pinned static docs site.
4. Verify `/api/health`, login/sessions, encrypted Redis connections, API/MCP, and alert
   monitoring recovery.
5. Never revert accepted writes by restoring a stale database snapshot as an application
   rollback; reconcile any in-flight alert/webhook deliveries idempotently.
