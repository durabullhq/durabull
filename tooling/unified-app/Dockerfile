# syntax=docker/dockerfile:1
# Built from the pruned workspace that scripts/build.ts stages under .build, so
# local Docker and CI build the exact same executable. The last stage, `render`, is
# everything in one container: public site, dashboard, API and jobs.
#
# Ahead-of-time compilation targets the machine it runs on; every stage is
# therefore pinned to the platform Render runs, linux/amd64.

FROM --platform=linux/amd64 oven/bun:1.5.0@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8 AS build
WORKDIR /app
COPY .build/json/ ./
RUN bun install --frozen-lockfile --ignore-scripts
COPY .build/full/ ./
WORKDIR /app/tooling/unified-app
RUN bun compile --production server/main.ts --outfile /out/durabull

FROM build AS public
COPY .build/edge/ /public/
RUN bun scripts/compress.ts /public

# The store of the demo accounts (docs/adr/0004). The server starts it, and only where
# DURABULL_DEMO_HOST is set. Comes with the libraries that the last stage does not have.
FROM --platform=linux/amd64 valkey/valkey:8.1-trixie@sha256:77155c89fcd7fd7a2c129f308630ca0807dc152b913897c7b03e5cfc29197dc0 AS kv
RUN set -eu; \
  mkdir -p /rootfs/usr/local/bin /rootfs/usr/lib/x86_64-linux-gnu; \
  cp /usr/local/bin/valkey-server /rootfs/usr/local/bin/; \
  ldd /usr/local/bin/valkey-server | awk '$3 ~ /^\// { print $3 }' \
    | grep -vE '/lib(c|m|ssl|crypto)\.so' \
    | while read -r library; do cp -L "$library" /rootfs/usr/lib/x86_64-linux-gnu/; done

FROM --platform=linux/amd64 gcr.io/distroless/cc-debian13:nonroot@sha256:147226966a55b5d45e282d5c504872f2b0abcc2ef2a3a7eba44f8e175f872bdd AS render
WORKDIR /app
ENV NODE_ENV=production \
    PORT=3000 \
    DURABULL_MIGRATIONS_DIR=/app/migrations \
    DURABULL_CLOUD=true \
    DURABULL_PUBLIC_DIR=/app/public \
    DURABULL_MARKETING_HOSTS=durabull.io,www.durabull.io \
    DURABULL_BACKGROUND_LEASE=true \
    DURABULL_SHUTDOWN_DRAIN_MS=20000
COPY --from=kv /rootfs/ /
COPY --from=build /out/durabull /app/durabull
COPY .build/migrations/ /app/migrations/
COPY --from=public /public/ /app/public/
EXPOSE 3000
ENTRYPOINT ["/app/durabull"]
