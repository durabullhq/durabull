# syntax=docker/dockerfile:1
# Built from the pruned workspace that scripts/build.ts stages under .build, so
# local Docker, CI and `wrangler deploy` build the exact same executable.
#
#   render      everything in one container: public site, dashboard, API and jobs
#   cloudflare  API and jobs; Cloudflare serves the files. Wrangler builds the last stage.
#
# Ahead-of-time compilation targets the machine it runs on; every stage is
# therefore pinned to the platform both run, linux/amd64.

FROM --platform=linux/amd64 oven/bun:1.5.0@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8 AS build
WORKDIR /app
COPY .build/json/ ./
RUN bun install --frozen-lockfile --ignore-scripts
COPY .build/full/ ./
WORKDIR /app/tooling/unified-app
RUN bun compile --production server/main.ts --outfile /out/durabull

FROM build AS public
COPY .build/edge/ /public/
RUN rm -f /public/_headers && bun scripts/compress.ts /public

FROM --platform=linux/amd64 gcr.io/distroless/cc-debian12:nonroot@sha256:9dac0a79194e45a7da0158a9c6da57b217585af0786db3845d1f0ec1a0dd182f AS runtime
WORKDIR /app
ENV NODE_ENV=production PORT=3000 DURABULL_MIGRATIONS_DIR=/app/migrations
COPY --from=build /out/durabull /app/durabull
COPY .build/migrations/ /app/migrations/
EXPOSE 3000
ENTRYPOINT ["/app/durabull"]

FROM runtime AS render
ENV DURABULL_CLOUD=true \
    DURABULL_PUBLIC_DIR=/app/public \
    DURABULL_MARKETING_HOSTS=durabull.io,www.durabull.io \
    DURABULL_BACKGROUND_LEASE=true \
    DURABULL_SHUTDOWN_DRAIN_MS=20000
COPY --from=public /public/ /app/public/

FROM runtime AS cloudflare
