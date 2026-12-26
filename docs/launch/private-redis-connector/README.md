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
- [ ] `DURABULL_CONNECTOR_ENABLED=true` is set in the Render dashboard (`tooling/unified-app/RENDER.md`).
- [ ] One real connector stays connected through Cloudflare and Render for a day and through one deploy.
