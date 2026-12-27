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
      `apps/web/src/lib/connector-command.ts` as well.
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
- [ ] The attack series of `docs/adr/0003-private-redis-connector.md` ran on the released code in a container
      with 0.5 CPU and 512 MB, including stalled replies next to honest traffic, and none of the runs was
      killed.
- [ ] **One organization.** The owner names it. `DURABULL_CONNECTOR_ENABLED=<organization id>` is set in the
      Render dashboard (`tooling/unified-app/RENDER.md`). Only it sees the connector and only its connectors
      are let in; the server checks both. The id is in the `organization` table and has 32 characters. A
      word such as `none` stops the start with a message.
- [ ] Its connector stays connected through Cloudflare and Render for a week and through at least one deploy.
      Memory of the container stays below 400 MB, and the log has no unexplained line
      `[connector] <connection id> closed: …`.
- [ ] **A few organizations**, separated by commas, for another week. They share the limits, so ask whether
      large pages loaded: one page above 1 MB is read at a time, and the others wait for up to 80 seconds.
      The same conditions hold.
- [ ] **Everybody.** Only then `DURABULL_CONNECTOR_ENABLED=true`.

To stop at any time, take an organization off the list, or set `false`. Its connections, tokens and rules
stay, and the connections are shown as unreachable.
