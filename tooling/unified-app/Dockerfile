# The build script prepares a pruned workspace and verified, platform-independent UI bundles
# under tooling/unified-app/.build so both local Docker and Wrangler deploy share one context.
FROM oven/bun:1.3.5 AS dependencies
WORKDIR /app
COPY .build/json/ ./
RUN bun install --omit=dev --frozen-lockfile --ignore-scripts

FROM oven/bun:1.3.5
WORKDIR /app
ENV NODE_ENV=production PORT=3000 DURABULL_WEB_RUNTIME=start
ENV DURABULL_REQUIRE_DATABASE=1 DURABULL_MIGRATIONS_DIR=/app/tooling/unified-app/migrations-compatible
COPY --from=dependencies /app/ ./
COPY .build/full/ ./
COPY .build/artifacts/web/ ./apps/web/
COPY .build/artifacts/migrations/ ./tooling/unified-app/migrations-compatible/
RUN mkdir -p /app/data && chown -R bun:bun /app/data
USER bun
EXPOSE 3000
ENTRYPOINT ["bun", "apps/web/server.ts"]
