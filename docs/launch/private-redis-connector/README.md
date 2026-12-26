# Launching the private Redis connector

The code is in every release, but nothing public mentions it: no documentation page, sitemap, search or
`llms.txt` entry, no story in the public catalog at `/ui/`, and no UI while the switch is off. The
connector's image and npm package **do not exist yet**. A public page that tells people to give their
`REDIS_URL` to a name nobody has claimed would let somebody else claim it.

Do these in order. Each step depends on the one before.

- [ ] `fix/connection-permissions` (#210) is merged and deployed. Without it, members who are not admins
      can disable or delete a private connection.
- [ ] The findings of the security review are closed.
- [ ] The npm scope `@durabull` and the GitHub organization `durabullhq` belong to us. If either name
      changes, change `connectorCommand` in
      `apps/web/src/components/connections/private-redis-connector.tsx` as well.
- [ ] Image and package are published and public (`packages/redis-connector/README.md`). Run both of the
      commands from the app once against a test connection.
- [ ] The documentation is published, in a pull request of its own:

      ```bash
      git mv docs/launch/private-redis-connector/private-redis-connector.mdx \
        apps/web/content/documentation/getting-started/
      git apply --3way docs/launch/private-redis-connector/published-docs.patch
      ```

      The patch adds the page to `meta.json` and the links and settings to six other pages and
      `.env.example`. In the same pull request, remove `DURABULL_PUBLIC_CATALOG` from
      `apps/storybook`, and this folder. The app links to the page, so it has to be live before the next step.
- [ ] The owner names the first organizations. `DURABULL_CONNECTOR_ENABLED=<organization id>,<organization id>`
      is set in the Render dashboard (`tooling/unified-app/RENDER.md`). Only they see the connector and only
      their connectors are let in; the server checks both. The ids are in the `organization` table.
- [ ] One real connector of theirs stays connected through Cloudflare and Render for a week and through at
      least one deploy. Memory of the container stays below 400 MB, and the log has no unexplained line
      `[connector] <connection id> closed: …`.
- [ ] Only then `DURABULL_CONNECTOR_ENABLED=true`, for everybody.

To stop at any time, take an organization off the list, or set `false`. Its connections, tokens and rules
stay, and the connections are shown as unreachable.
