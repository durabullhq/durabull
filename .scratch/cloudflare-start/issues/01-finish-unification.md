# Finish source, build and deployment unification

Status: ready-for-human

## Goal

One full-stack TanStack Start application, one application build and one Cloudflare deploy
command. No permanently hosted staging environment. Test locally with Docker. Preserve
all current URLs and functionality. Keep Render serving production until cutover review.

## Completed in this PR

1. Consolidated all public routes, components, styles, unit tests, MDX documentation, static
   marketing assets, search indexes, `llms.txt`, `sitemap.xml`, editorial OG images (Satori +
   Resvg), and Storybook `/ui/` build ownership into `apps/web`.
2. Replaced the virtual route generator and all temporary Next compatibility adapters with
   native TanStack Start file-based routes (`apps/web/src/routes/~marketing*.tsx`) including
   404 and error pages. Removed `apps/docs/` and Next.js dependencies while preserving
   `apps/web/dist` for Render rollback, Electron desktop, and self-hosted Docker.
3. Updated Storybook (`apps/storybook`) and CI workflows to import unified marketing modules,
   enforce catalog coverage, and test `/ui/` hosting directly against the unified Start server.
4. Upgraded `@tanstack/react-start` to `1.168.61` (resolving the Socket CVE flagged by React
   Doctor on `1.157.18`), pinned `zod@4.4.3` in `packages/mcp` (keeping the MCP App bundle
   byte-identical to `main`), and cleared all React Doctor and CI checks.
5. Added one documented Cloudflare deployment command (`bun run deploy:cloudflare`) backed by
   a minimal infrastructure-only Worker + Durable Object Container lifecycle wrapper
   (`tooling/unified-app/wrangler.jsonc`, `tooling/unified-app/cloudflare/worker.ts`) using
   `instance_type: "basic"`, `max_instances: 1`, `enableInternet = true`, explicit env var
   allowlist, and `*/5 * * * *` cron keep-alive so always-on background monitoring never sleeps.
6. Documented always-on runtime requirements, external dependencies, deployment commands,
   cutover checklist, and rollback procedure.

## Remaining human review & cutover gates

- Ensure commits are signed with a GitHub-registered SSH/GPG signing key so they satisfy
  `main`'s `required_signatures` rule without weakening repository rules.
- Pin Render's static docs site and application image (and pause automated Render deploys)
  before merging to `main` while Render remains a rollback target.
- Review and approve live Cloudflare Beta/production cutover, secrets provisioning, external
  PostgreSQL connectivity from Cloudflare Containers, callback URLs, DNS reversal, and Render
  background ownership handoff.
