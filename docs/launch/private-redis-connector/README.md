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
      `apps/storybook`, and `published-docs.patch`. Keep this file: the steps below and
      `tooling/unified-app/RENDER.md` need it until the last box is ticked. The app links to the page, so it
      has to be live before the next step.

### Before the first trial

- [ ] **Hard gate.** The attack series of `docs/adr/0003-private-redis-connector.md` ran on the released code in a container
      with 0.5 CPU and 512 MB, including stalled replies next to honest traffic and commands that are not taken
      (alone and together with stalled replies). None of the runs was killed, and none was above 480 MB. Collecting
      garbage took less than half a second each time, or `collectEveryMs` was raised and the series repeated.
      On a busy Mac the worst runs came to 472 to 498 MB, so this can fail. Then lower the limits in
      `apps/api/src/connector/limits.ts` and repeat it. Do not start the trial without it.
- [ ] Every dialog that changes something shows the error of the API. Several older ones do not, so nobody sees that
      a change may have been made.
- [ ] Bulk retry, invoke, remove and purge report three results: done, uncertain and not tried. Now the one job whose
      answer was lost looks like any other failure.

### The trial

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

### Before opening to everybody

- [ ] A page that needs more than 5 seconds loads although all 96 places stay taken. Now it may never load: 0 times in
      10 minutes in a simulation with more than 100 quick customers.
- [ ] Several large jobs can be added at once. Now about 4 MB of writes without an answer fit on one connection, so one of
      five jobs of 900 KB was refused, with a message that blames the connector.
- [ ] A few organizations cannot block large writes of all others. Now 8 or 9 with one unanswered job of 900 KB each can.
- [ ] About 20 organizations cannot slow everybody down with replies that announce large arrays. Now a page of 200 KB then
      takes 10 seconds or more. Five of them do little harm: the longest page took 4 seconds.
- [ ] **Everybody.** Only then `DURABULL_CONNECTOR_ENABLED=true`.
- [ ] Nothing refers to this folder any more, and it is removed.

## How many customers fit

For one container with 0.5 CPU and 512 MB, of which the application uses 235 to 300 MB at rest. Measured on a Mac
with the whole application loaded, so the first two rows are limits in the code, and the others are estimates
until the attack series has run in the container.

| What | Fits | What ends first |
| --- | --- | --- |
| Connectors that are online | 400 | Places. They take 4 MB, and a customer with two servers needs two |
| Connections that load a page in the same moment | 96 | Places. The others try again for about a second, then show an error |
| Customers who each load a page of 200 KB every 5 seconds | about 150 | CPU. All 390 loaded on a Mac, with 14 % of one core for the tunnel alone |
| Queues opened within 5 minutes, direct connections included | about 1,000, for example 50 customers with 20 each | Memory, about 47 KB each |
| Customers who read pages above 1 MB at the same time | about 10 | Such pages load one at a time. With ten customers and 5 MB each: half within 3 to 4 s, the longest 4 to 15 s |

Take a bigger plan (1 CPU, 2 GB) when one of these is true:

- More than 200 connectors are online, or more than 50 customers use them at the same time.
- The container uses more than 400 MB for longer than a few minutes.
- The log has a line `[connector] No room: refused …`.
- Customers report that large pages wait, and none of them sends replies that never end.

A bigger plan alone changes nothing for the connector: raise `sessions`, `streams` and `heldTotal` in
`apps/api/src/connector/limits.ts` with it, and repeat the attack series.

When there is no room, the organization with the most connectors or open connections gives way first, but
not its last two. After that only a connection goes that is idle, or has waited more than 5 seconds for an answer.
Organizations that are not on the list of `DURABULL_CONNECTOR_ENABLED` take no place, however
many try. With `true` there is no list, so 400 organizations with one connector each fill the server and the
next one is refused until one leaves.

To stop at any time, take an organization off the list, or set `false`. Its connections, tokens and rules
stay, and the connections are shown as unreachable.
