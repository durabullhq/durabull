# Consolidate Durabull into one full-stack application

The end goal is one deployed application and one Cloudflare deployment command. Preserve
production URLs and behavior, and keep Render production until explicit cutover review. No
permanent staging deployment or new database provider is needed; verification uses local Docker.
The fleet demo workload is outside the goal.

## Checkpoint 1 (PR #197): runtime consolidation

One Bun process served the Start public site, dashboard and native API while importing public
source from `apps/docs` through temporary build-time Next adapters.

## Checkpoint 2 (stacked PR): full source, build, and deployment unification

- All public pages, components, styles, unit tests, documentation MDX, and static assets are
  consolidated directly into `apps/web` (`src/marketing/`, `content/documentation/`,
  `public-marketing/`).
- Temporary Next adapters, the virtual route generator, `apps/docs/`, and all Next.js
  dependencies are removed. Public routes are native TanStack Start file-based routes under
  `apps/web/src/routes/~marketing*.tsx` with dedicated 404 and error pages.
- Search indexes (`/api/search`, `/search-index.json`), `llms.txt`, `llms-full.txt`,
  `sitemap.xml`, `mcp-app.html`, editorial OG PNGs (via Satori + Resvg), and Storybook `/ui/`
  are produced by one unified build step (`apps/web/scripts/prepare-marketing.ts`).
- `apps/web/dist` remains available as the SPA artifact for Render rollback, Electron desktop,
  and self-hosted Docker deployments.
- One documented Cloudflare deployment command (`bun run deploy:cloudflare`) manages the thin
  infrastructure-only Worker + Container lifecycle wrapper (`tooling/unified-app/wrangler.jsonc`
  and `tooling/unified-app/cloudflare/worker.ts`) running the native Bun container (`basic`
  always-on instance with 5-minute cron health keep-alive).
- Render continues serving production unchanged until explicit cutover review and approval.

See [issue 01](issues/01-finish-unification.md), [verification](verification.md), and
[rollback](rollback.md).
