# Unification verification

This stacked PR completes source, build, and Cloudflare deployment unification on top of PR #197
(`luskin/cloudflare-start`). All verification runs locally with disposable Docker PostgreSQL 18
and Redis 8; no permanent staging environment, live Cloudflare deployment, DNS change, or Render
change was made.

## Local verification results (`luskin/cloudflare-start-unification`)

- **Frozen-lockfile install**: `bun install --frozen-lockfile` passed cleanly with Next.js (`apps/docs`) removed.
- **Repository lint & formatting**: `bun run lint` (12/12 tasks) and `bun run format:check` (12/12 tasks) passed.
- **Repository type checking**: `bun run typecheck` (14/14 tasks, including `@durabull/unified-app` Worker `tsc --noEmit`) passed.
- **React Doctor**: `bun run doctor:changed` passed with 0 errors (`@tanstack/react-start` upgraded to `1.168.61`, resolving the `1.157.18` Socket CVE; route hook and effect state-sync issues fixed).
- **Dashboard & Marketing unit tests**: **75 files / 485 tests passed** in `apps/web` (including 33 moved marketing tests, Google Analytics `Arguments` shim & canonical-host gating tests, and SSR/client `data-surface` host parity tests).
- **API test suite**: **63 files / 629 tests / 3,919 assertions passed** (including standby skipping `syncStoredEnforcement()`, bounded shutdown drain always reaching `closeDb()`, and ephemeral `DURABULL_REDIS_URL_ENCRYPTION_KEY` for alert-monitor tests).
- **DAL encryption-key parity**: `redis-connection.encryption.test.ts` verified `verifyEncryptionKeyParity()` passes on matching key and fails closed on mismatched key.
- **MCP check**: `bun run mcp:check` passed (**17 files / 124 tests / 1,620 assertions**, including `docs-consistency.test.ts` against `apps/web/content/documentation/integrations/mcp-server.mdx` and deduplicated 718 KB MCP App bundle matching `origin/main`).
- **Auth & mode unit tests**: **5 files / 30 tests / 122 assertions passed** (`packages/auth`, `env-redis-connections`, `authless`).
- **Unified routing, shutdown drain, & Cloudflare Worker helpers**: open-redirect hardening (`//`, `/\`, encoded separators), `www.durabull.io` single-hop 301 redirect, `ETag`/`304`, `Range`/`206`/`416`, `X-Robots-Tag: noindex, nofollow`, `cf-container-target-port` header stripping, and rollback container fencing all passed.
- **Live non-default marketing host & `dev:unified` probes**:
  - Playwright against built Start server with `DURABULL_MARKETING_HOSTS=127.0.0.1` confirmed 0 React `#418` hydration errors, `data-surface="marketing"`, `docs.css` scoped strictly to `/documentation/` after `marketing.css` + `fonts.css` (`body` `display: block` on `/pricing/`, `flex` on `/documentation/`), `404 — Page Not Found | Durabull` title, and `X-Robots-Tag: noindex, nofollow`.
  - `dev:unified` verified 200 responses on `/`, `/pricing/`, `/mcp`, `/mcp/`, `/documentation/`, `/api/search` (JSON), and `/screenshots/queues.png`.
- **Storybook UI catalog**:
  - Coverage (`bun run --cwd apps/storybook test`): **212 UI modules/screens; MCP app views covered; 9 documented infrastructure exclusions**.
  - Lint, format, typecheck: passed.
  - `/ui/` hosting Playwright test (`bun run --cwd apps/storybook test:hosting`) against the unified Start server: **2/2 passed** (confirmed MSW service worker scoped strictly to `/ui/`, fonts, screenshots, and MCP app iframe bridge).
- **Desktop build & tests**: `bun run build:desktop` (3/3 tasks) + **7/7 desktop launcher tests passed**.
- **Self-hosted Docker image**: `docker build -f tooling/docker/Dockerfile` built all 28/28 stages cleanly (local `docker-image-smoke.sh` compose network creation hit host Docker Desktop's pre-existing network pool limit; CI runs the full `Docker Image Smoke Test` job).
- **Unified image & exact-image A/B/A/B rollback (`durabull-unified:review`, `linux/amd64`, `--memory 1g`)**:
  - `bun run build:unified`: built SPA (`apps/web/dist`), unified Start + 34 docs + 69 search index entries + 48 editorial OG PNGs (Satori + Resvg) + Storybook `/ui/` (`apps/web/dist-start`), rollback-compatible migrations through `20261112140000_slack_install_time_and_refresh_generation` (deferring `20261124120000_remove_beta_transition`), and Linux AMD64 Docker image.
  - `bun tooling/unified-app/scripts/local-proof.ts` (disposable PostgreSQL 18 + Redis 8 with self-signed TLS `allowSelfSignedCerts: true`):
    - Retained Render production baseline image ↔ unified candidate **A → B → A → B** retained sessions, encrypted Redis connections, BullMQ jobs, and legacy `migration_grant_expires_at` column.
    - Full API parity passed on both images (signup, org, Redis discovery over self-signed TLS, tenant isolation, MCP discovery/auth/catalog/OAuth PKCE/scopes, queue mutations, Slack raw-body HMAC signatures, sign-out).
    - **Background alert monitoring + restart recovery**: created a `redis_health` rule, verified the background monitor fired an incident over self-signed TLS, cleanly restarted the unified container, and confirmed the firing incident persisted across restart.
    - **Public artifacts, `/ui/`, redirects, 404**: verified `/robots.txt`, `/sitemap.xml`, `/llms.txt`, `/llms-full.txt`, `/api/search`, `/search-index.json`, `/mcp-app.html`, `/images/editorial/compare.png`, `/ui` → 308 `/ui/`, `/ui/`, `/ui/index.json`, `/mcp?source=proof` → 308 `/mcp/?source=proof`, `/nonexistent-public-route/` → 404, and `/~marketing/` → 404.
    - **Measured container memory**: **417.5 MiB / 1 GiB** (fits comfortably inside Cloudflare Containers `basic` 1 GiB RAM limit).
- **Playwright browser proof against unified Docker image**: passed login, organization creation, self-signed TLS Redis connection & job creation, **19 authenticated dashboard deep links**, refresh, logout, mobile viewport (`390×844`) + reduced motion, **10 public marketing/docs/compare/blog/pricing/Slack routes**, and styled 404 page with **0 browser page errors**. All disposable Docker containers, networks, and `/tmp/durabull-unified-fixture.json` verified removed afterward.
- **Cloudflare Wrangler dry-run**: `bun run deploy:cloudflare -- --dry-run --skip-stage` (standby, `DURABULL_BACKGROUND_ENABLED=false`, `DURABULL_BILLING_ENABLED=false`) and `bun run deploy:cloudflare -- --env production --dry-run --skip-stage` (production, `DURABULL_BACKGROUND_ENABLED=true`, `DURABULL_BILLING_ENABLED=true`) both passed with Wrangler `4.176.0` (Node `22.22.3`, active profile `durabull`, 58.79 KiB / 14.70 KiB gzip Worker bundle).
- **Original checkout preservation**: unrelated uncommitted landing prototype in the main checkout left untouched.

## Honest limits & remaining cloud release checks

Local Docker tests and Wrangler `--dry-run` **cannot** prove:
1. Outbound network reachability and latency from Cloudflare Containers to production PostgreSQL and customer Redis endpoints.
2. Live third-party webhook/OAuth callbacks (Stripe, Slack, Linear, Google/GitHub OAuth, MCP OAuth) over public Cloudflare custom domains.
3. Actual container CPU and memory utilization under live production load.
4. Repository signature policy on `main`: `main` enforces `required_signatures`. Ensure commits are signed with a GitHub-registered SSH/GPG signing key before merging to `main`; do not weaken repository rules.
