# Consolidate Durabull into one full-stack application

The end goal is one deployed application and one Cloudflare deployment command. Preserve
production URLs and behavior, and keep Render production until explicit cutover review. No
permanent staging deployment or new database provider is needed; verification uses local Docker.

## Checkpoint 1: runtime consolidation

One Bun process served the Start public site, dashboard and native API while importing public
source from `apps/docs` through temporary build-time Next adapters.

## Checkpoint 2: full source, build, and deployment unification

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
- One Cloudflare deployment command: `bun run deploy:cloudflare`.

## Checkpoint 3: production-ready on Cloudflare

- Public pages and documentation are rendered at build time and served, like the dashboard, as
  static files from Cloudflare's edge. The container only runs the API and background jobs.
- The API is compiled ahead of time with Bun 1.5. The image shrank from 2.15 GB to 92 MB and memory
  from 417 MiB to 82 MiB, so 512 MiB is enough.
- The demo's Redis, workload and refresh job moved into the container, because they were part of
  Render's bill. This replaces the earlier decision to leave the demo workload out.
- The container is managed through Cloudflare's current API instead of the deprecated one, with
  deployments that keep the old version serving until the new one is healthy.
- Production moves hostname by hostname with instant rollback; see [rollback](rollback.md).

See [issue 01](issues/01-finish-unification.md) and [verification](verification.md).
