# Rollback contract & cutover checklist

Render continues serving production throughout PR #197 and this stacked unification PR. Do not
change Render's build command, custom domains, secrets, or running background loops until
cutover is explicitly reviewed and approved.

## Current Production Baselines (Recheck Before Cutover)

- Render app image verified in local A/B/A/B:
  `ghcr.io/durabullhq/durabull@sha256:b280e203634e8c6eb439101f52ae7c06dcefeeb7e8681b8bc4992d1ec174dd56`
- Production public source baseline: Render docs commit
  `68487a3630727960e85e7214a71dc3f8b2a3ed6f`

Recheck both digests/commits immediately before cutover because auto-deploys can advance them.

## Rollback-Compatible Database Schema

The unified Docker image packages migrations only through
`20261112140000_slack_install_time_and_refresh_generation`, selected via
`DURABULL_MIGRATIONS_DIR=/app/tooling/unified-app/migrations-compatible`. The next repository
migration (`20261124120000_remove_beta_transition`) drops columns (`migration_grant_expires_at`,
etc.) that the current Render image still reads.

- **Do not** run the full default migration directory on production during the rollback window.
- **Do not** edit historical SQL or mark `20261124120000_remove_beta_transition` as applied.
- **Only** retire Render and apply destructive migrations after an explicit rollback-window
  closure decision.

## Pre-Cutover Review Checklist (Requires Explicit User Approval)

Local Docker verification cannot prove cloud networking, live third-party callbacks, or
production resource utilization. Before running `bun run deploy:cloudflare -- --env production`:

1. **Repository signature rule**: `main` enforces `required_signatures` (ruleset `13162796`).
   Commits are SSH-signed with local `user.signingkey` (`/Users/gregg/.ssh/id_rsa.pub`), which
   GitHub currently reports as `verified: false` (`reason: "unknown_key"`). Register the key as a
   GitHub SSH Signing Key (or re-sign with a registered key) before merging to `main` — do not
   weaken repository rules.
2. **Cloudflare secrets**: Provision required secrets on `durabull-production` via
   `wrangler secret put` (`DATABASE_URL`, `BETTER_AUTH_SECRET`,
   `DURABULL_REDIS_URL_ENCRYPTION_KEY`, `DURABULL_SECRET_ENCRYPTION_KEY`, plus OAuth, Stripe,
   Slack, Linear, Resend, PostHog, and telemetry secrets matching Render).
3. **Database reachability**: Verify the Cloudflare Container can reach production PostgreSQL
   (firewall/IP allowlist, TLS mode, pooler vs `DATABASE_MIGRATION_URL`) and confirm backup
   policy + point-in-time recovery.
4. **Live provider callbacks & webhooks**: Verify OAuth redirects (Google, GitHub, Slack,
   Linear, MCP OAuth), Stripe webhook delivery & raw-body signature verification, Slack Events
   API & interactivity signatures, and outbound Redis/BullMQ TLS (including self-signed certs).
5. **Authoritative DNS capture**: Record current DNS records, TTLs, and proxy flags for
   `durabull.io`, `www.durabull.io`, and `app.durabull.io`, plus reversible DNS commands.
6. **Single background-loop owner**: The current Render image lacks
   `DURABULL_BACKGROUND_ENABLED`, so setting an env var on Render will not stop its loops.
   Keep Cloudflare deployed in standby (`DURABULL_BACKGROUND_ENABLED=false`) until the cutover
   window, then suspend Render's app service (or roll a transition release) once when flipping
   Cloudflare to `DURABULL_BACKGROUND_ENABLED=true` so alerts/billing never run twice.
7. **Observation & rollback triggers**: Define post-cutover health gates (`/api/health`, login,
   org/connection/job ops, `/mcp`, public SSR + `/ui/`, alert monitor firing, and container
   memory/CPU staying within `basic` instance limits).

## Rollback Procedures

### Frontend-only fallback
Set `DURABULL_WEB_RUNTIME=spa` on Cloudflare to serve the legacy dashboard SPA while retaining
public SSR on Start.

### Full rollback to Render
1. Disable Cloudflare background producers (`DURABULL_BACKGROUND_ENABLED=false` or remove
   production routes/cron on `durabull-production`).
2. Restore DNS for `durabull.io`, `www.durabull.io`, and `app.durabull.io` to Render.
3. Resume Render's retained app image and static docs site.
4. Verify `/api/health`, login/sessions, encrypted Redis connections, API/MCP, and alert
   monitoring recovery.
5. Never revert accepted writes by restoring a stale database snapshot as an application
   rollback; reconcile any in-flight alert/webhook deliveries idempotently.
