# Durabull Redis connector

Connects a Redis server in a private network to Durabull. It opens outbound connections only: one
WebSocket to Durabull, and TCP connections to the one Redis in its own configuration.

**Not released yet.** Neither the image nor the npm package has been published. Until this notice is
gone, do not install anything under these names; run it from this repository.

User documentation, unpublished as well: `docs/launch/private-redis-connector/`.
Design, protocol and threat model: `docs/adr/0003-private-redis-connector.md`.

## Run it

From source, with Bun:

```bash
DURABULL_CONNECTOR_TOKEN=dbrc_... REDIS_URL=redis://localhost:6379 \
DURABULL_URL=http://localhost:3001 bun packages/redis-connector/src/cli.ts
```

As an image:

```bash
docker build -t durabull-redis-connector packages/redis-connector
docker run --rm -e DURABULL_CONNECTOR_TOKEN=dbrc_... -e REDIS_URL=redis://redis:6379 \
  durabull-redis-connector
```

`--check` tests the connection to Redis and exits, `--help` lists every setting.

## Test it

```bash
bun run --cwd packages/redis-connector test
bun test apps/api/src/connector
DURABULL_TEST_REDIS_URL=redis://localhost:6379 bun test apps/api/src/connector/end-to-end.test.ts
cd apps/api && bun src/connector/benchmark.ts
```

## Publish it (owner)

Nothing publishes this package automatically. This is one step of
`docs/launch/private-redis-connector/README.md`. The app shows commands with these two names, so publish
both before setting `DURABULL_CONNECTOR_ENABLED=true` anywhere:

1. Set the version in `package.json`. The major version is the tag that the app shows (`:1`, `@1`), so
   raise it only together with `connectorCommand` in
   `apps/web/src/components/connections/private-redis-connector.tsx`.
2. Image, for both architectures, after `docker login ghcr.io`:

   ```bash
   cd packages/redis-connector
   docker buildx build --platform linux/amd64,linux/arm64 --push \
     -t ghcr.io/durabullhq/redis-connector:1.0.0 -t ghcr.io/durabullhq/redis-connector:1 .
   ```

   Then make the package public in the organization's package settings.
3. npm, from a copy, because the workspace's own `package.json` is private and exports its sources:

   ```bash
   bun run build
   copy=$(mktemp -d) && cp -R package.json README.md dist "$copy" && cd "$copy"
   npm pkg delete private exports devDependencies scripts
   npm publish --access public
   ```

4. Run both published commands once against a test connection, and remove the notice above.

## Compatibility

The protocol version is in the path and in a header. A server that no longer supports a connector's
version answers `426` with a sentence that the connector prints. Keep supporting a version for as long
as customers run it: nobody updates a connector on the day Durabull is deployed.
