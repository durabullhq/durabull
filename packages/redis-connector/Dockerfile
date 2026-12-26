# syntax=docker/dockerfile:1
# Build from this directory: docker build -t durabull-redis-connector packages/redis-connector

FROM oven/bun:1.5.0 AS build
WORKDIR /app
COPY package.json ./
COPY src ./src
# No runtime dependencies, so there is nothing to install.
RUN bun run build

FROM node:24-alpine
LABEL org.opencontainers.image.licenses="Apache-2.0"
ENV NODE_ENV=production
COPY --from=build /app/dist/cli.js /app/cli.mjs
USER node
ENTRYPOINT ["node", "/app/cli.mjs"]
