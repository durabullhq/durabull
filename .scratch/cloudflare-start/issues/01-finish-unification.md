# Finish source, build and deployment unification

Status: ready-for-agent

## Goal

One full-stack TanStack Start application, one application build and one Cloudflare deploy
command. No permanently hosted staging environment. Test locally with Docker. Preserve
all current URLs and functionality. Keep Render serving production until cutover review.

## Starting point

`apps/web/server.ts` already cohosts public SSR, client dashboard and the existing native
backend in one process. `tooling/unified-app` builds and tests a single Docker image.
`apps/web/marketing` imports the production docs source with temporary Next adapters.
The prototype in the original checkout is unrelated and must not become the baseline.

## Work

1. Move public routes, MDX/content, assets, search and metadata ownership into the unified
   app or shared packages. Replace the virtual route generator and Next adapters with
   native Start routes/components. Preserve Storybook `/ui/`, robots/sitemap/llms files,
   redirects, 404/error pages, fonts, canonical URLs, query strings and mobile/reduced-motion behavior.
2. Remove the separate docs build/deploy requirement only after parity. Maintain a separate
   SPA output where Electron/self-hosting requires it; that artifact is not a second cloud app.
3. Keep backend business logic shared/native. Provide the minimal Cloudflare lifecycle
   wrapper and one command/config for deploying the full app. Avoid reintroducing a separate
   Worker API or PostgreSQL/Redis datastore in ephemeral container storage. The previous
   native Workers runtime failed opt-in self-signed Redis TLS parity.
4. Budget an always-running production monitor. Container sleep stops alerts/billing work;
   fleet retirement does not remove those functions. Reuse the paid plan/account and preserve
   $25 hosting target. No new paid services or persistent credentials without authorization.
5. Repeat local regression and exact-image rollback tests. Before any production cutover,
   review real database connectivity, secrets/callback configuration, DNS reversal, cost,
   background ownership, and observation criteria. Local tests cannot establish cloud
   reachability or measured cloud cost. Do not create staging simply to satisfy a checklist.

## Acceptance

- One app build/deploy entrypoint; no docs/API deployments operated separately on Cloudflare.
- Production public baseline and existing authenticated/authless/MCP/integration contracts pass.
- Desktop and supported self-hosted behavior remain working.
- Local Docker tests are reproducible with disposable data and reliable cleanup.
- Compatible migrations and rollback preserved; Render and production routing unchanged
  until the user explicitly reviews and approves cutover.
