# The public demo, set aside

Nothing in here runs in production. The demo was retired together with Render, and its source is kept
for a later rethink. `cloudflare/production.test.ts` fails if any of it gets back into the production
executable or its settings.

| Part | Where |
| --- | --- |
| Traffic generator | `packages/fleet-demo-workload` |
| Wipe and reseed | `tooling/scripts/seed-demo-account.ts` |
| Health check | `tooling/scripts/check-demo-health.ts` |
| Running all of it next to the API in one container | `supervisor.ts` in this folder |

`bun run dev:demo` and `bun run workload:dev` still work for local development.

**Reseeding starts with `FLUSHDB`.** Never point the demo at a Redis that holds anything else.

## How the supervisor was wired up

It starts Redis, the reseeding and the traffic generator as child processes of the server. Should it
be used again, it needs what was removed with it:

- `server/main.ts` chose a role from the first argument: `demo-workload` imported
  `packages/fleet-demo-workload/src/index`, `demo-seed` imported `tooling/scripts/seed-demo-account`.
- `server/server.ts` called `planDemo(process.env)` and `superviseDemo(plan)` after it started to
  listen, and registered `stop` with `onServerShutdown`. Errors were only logged.
- `package.json` depended on `@durabull/fleet-demo-workload` and `@durabull/scripts`.
- The settings `DURABULL_DEMO_ENABLED`, `DURABULL_DEMO_ACCOUNT_REDIS_CONNECTION_STRING`,
  `DURABULL_DEMO_REDIS_MAX_MB` and `WORKLOAD_*` were passed on to the container.
- The `Dockerfile` had one more stage, copied into the last one with `COPY --from=redis /rootfs/ /`:

```dockerfile
FROM --platform=linux/amd64 valkey/valkey:8.1-bookworm@sha256:fea8b3e67b15729d4bb70589eb03367bab9ad1ee89c876f54327fc7c6e618571 AS redis
RUN set -eu; \
  mkdir -p /rootfs/usr/local/bin /rootfs/usr/lib/x86_64-linux-gnu; \
  cp /usr/local/bin/valkey-server /rootfs/usr/local/bin/redis-server; \
  ldd /usr/local/bin/valkey-server | awk '$3 ~ /^\// { print $3 }' \
    | grep -vE '/lib(c|m|ssl|crypto)\.so' \
    | while read -r library; do cp -L "$library" /rootfs/usr/lib/x86_64-linux-gnu/; done
```
