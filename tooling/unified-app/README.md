# One full-stack runtime, local verification

This is the consolidation stage. `apps/web/server.ts` starts **one Bun process** serving
TanStack Start pages, the dashboard, and the existing backend. It does not deploy anything.
No staging subscription, cloud resources, or separate API process is needed for these tests.

## Commands

Requirements: Bun 1.3.5, supported Node (verified with 22.22.3), Docker, and OpenSSL.
From the repository root:

```sh
bun install --frozen-lockfile
bun run build:unified
bun run test:unified
```

The build produces `durabull-unified:review`. The test creates isolated Docker PostgreSQL
and Redis (including self-signed TLS), runs the exact previous Render image and candidate
A → B → A → B, and removes its containers/network in cleanup. The baseline image is pinned
in `scripts/local-proof.ts`; downloading it may require existing GHCR access. No Cloudflare
credentials are used. Never point this test at production databases or queues.

For interactive browser testing, `bun tooling/unified-app/scripts/local-proof.ts --keep`
retains the disposable fixture until SIGTERM. Its `/tmp/durabull-unified-fixture.json`
contains test credentials: do not commit or share it. Safe results are written to
`/tmp/durabull-unified-rollback-results.json`. Run one fixture at a time on a workstation.

While the `--keep` fixture is running, use a second terminal:

```sh
cd apps/web && bun x playwright install chromium && cd ../..
bun run --cwd tooling/unified-app test:browser
```

The browser check exercises real login/logout, organization and connection setup, jobs,
19 dashboard deep links, public pages, mobile layout and reduced motion. It only accepts
the local Docker fixture. Chromium is visible by default; CI=true uses headless mode.
Stop the fixture with SIGTERM afterward so its cleanup removes test secrets and containers.

A direct local run after building is `bun apps/web/server.ts`, using the existing environment
configuration. Public pages use `localhost`; dashboard/API use `127.0.0.1` on the same port.
Production preserves apex/www and app hostnames, especially their different `/mcp` meanings.
Do not switch existing Render commands or routes as part of this change.

## Scope

- Public pages render through Start. The dashboard retains its existing client behavior.
- The original `dist` SPA stays available to Render, desktop and self-hosted deployments.
- Public components/content temporarily remain in `apps/docs`; build-time adapters replace
  Next-specific imports. There is no Next server in the unified image.
- `DURABULL_WEB_RUNTIME=spa` restores the old dashboard frontend while retaining public SSR.
- Background work drains before PostgreSQL closes. `DURABULL_BACKGROUND_ENABLED=false`
  disables automatic background jobs for isolated tests/standby, not all foreground mutations.
- The image requires external PostgreSQL. Its data is never kept in an ephemeral container.

## Rollback schema

The image packages migrations only through
`20261112140000_slack_install_time_and_refresh_generation`, selected by
`DURABULL_MIGRATIONS_DIR`. Later destructive migration `20261124120000_remove_beta_transition`
is deferred and **not marked applied**, because the existing Render image needs its legacy
columns. Historical SQL is untouched. This is a temporary release compatibility rule;
revisit it only after the old image's rollback window is explicitly retired.

## Next stage

See [the local issue](../../.scratch/cloudflare-start/issues/01-finish-unification.md).
Move shared public content/components into the unified app or shared packages, remove the
Next adapters and separate docs build, and provide one Cloudflare deployment command.
Cloudflare's thin Worker/Container lifecycle wrapper should be infrastructure managed by
that command, not another business-logic application. Preserve native Redis TLS behavior;
the earlier native Workers experiment failed self-signed certificate compatibility.
Render stays production until a separate cutover review.
