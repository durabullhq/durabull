# Durabull in one container

This package builds the image that Durabull Cloud runs: the public site, the dashboard, the API and
the background jobs in one container. [RENDER.md](RENDER.md) describes how it runs in production, how
a merge to `main` is released and how to go back.

| Part | Source |
| --- | --- |
| Public site, documentation, `/ui/` catalog | Static files rendered at build time by `apps/web/scripts/build-edge.ts` |
| Dashboard | Static files from `apps/web` (`vite build`) |
| Request routing | `apps/web/server/site.ts`, `server/surface.ts` |
| API, MCP, auth, billing, alerts, background jobs | One executable compiled with `bun compile` from `server/main.ts` |
| Demo accounts for visitors | `apps/api/src/demo`, jobs from `packages/fleet-demo-workload`, and `valkey-server`, which the server starts itself |

PostgreSQL and customers' Redis servers are elsewhere. Nothing in the container needs to survive: its
disk is empty after every restart.

A service without a domain of its own shows the dashboard. `?surface=site` and `?surface=app` switch
between the two there, and a cookie remembers the choice.

## Working on it

Needs the Bun and Node.js versions in `.tool-versions`, Docker and OpenSSL.

```sh
bun run build:unified          # static files and the container image
bun tooling/unified-app/scripts/smoke.ts   # runs that image like Render does, including a deploy
bun run test:unified           # that image and an older one in turn, on the same data
bun run --cwd tooling/unified-app test
bun run --cwd tooling/unified-app typecheck
```

`test:unified` starts throwaway databases, runs the last image from before the single container and
the new one alternately against them, and checks that sessions, encrypted connections, jobs and
alerts survive every switch. With `bun tooling/unified-app/scripts/local-proof.ts --keep` it stays up
for `bun run --cwd tooling/unified-app test:browser`.

To run everything in one Bun process without Docker:

```sh
bun run build:edge
bun apps/web/server.ts         # site on http://localhost:3000, dashboard on http://127.0.0.1:3000
```
