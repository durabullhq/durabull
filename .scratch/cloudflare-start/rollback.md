# Moving production from Render to Cloudflare, and back

Render keeps running, unchanged, until the last section. Every step before that can be undone.

Why this order is safe:

- Both platforms use the same database, secrets and hostnames, so sessions, connections and
  tokens keep working on either side.
- Background jobs have one owner at any time: Render until it is suspended, Cloudflare after.
- Hostnames move by turning on Cloudflare's proxy for their existing DNS records. The records keep
  pointing at Render, so removing a Worker route sends that hostname back within seconds.

## 1. Before merging to `main`

Merging removes `apps/docs`, and the next release image contains a migration that Render's
current image cannot live with.

- [ ] Render docs site: turn off auto-deploy, note the deployed commit.
- [ ] Render app: pin the image to the deployed version (v1.49.0), not `latest`.
- [ ] GitHub: remove or empty `CLOUD_DEPLOY_HOOK_URL`, so that a release cannot redeploy Render.
- [ ] Do not publish a release until step 7 is done.

## 2. Test deployment

Shares the production database but runs no background jobs, no billing and no demo.

- [ ] The newest row of `__drizzle_migrations` is `20261112140000`, so starting it changes nothing.
- [ ] PostgreSQL (PlanetScale, us-west-2) accepts connections from anywhere. Cloudflare publishes no
      fixed outgoing addresses for containers, so do not add PlanetScale IP restrictions: they
      would lock the application out.
- [ ] Put the workers.dev address in `tooling/unified-app/.env.local` as `DURABULL_TEST_URL`.
- [ ] `bun run deploy:cloudflare`, then copy the secrets with `node scripts/copy-secrets.ts <file>`.
- [ ] Check sign-in, connections, queues, jobs, MCP and both sites. `?surface=site` and
      `?surface=app` switch between them.
- [ ] Two visitors have separate rate limits: `X-RateLimit-Remaining` on `/api/health` counts down
      separately from two networks.
- [ ] Watch CPU, memory and database latency for a day.

Signing in with Google or GitHub only works there if its callback address is added at the provider.

## 3. Move DNS hosting to Cloudflare

Visitors notice nothing: the answers stay the same.

- [ ] Export the zone at GoDaddy and import it at Cloudflare. Compare every record, above all MX, SPF
      (`TXT @` and `_spfm`), `resend._domainkey`, `google._domainkey`, `send`, `_dmarc` and
      `google-site-verification`.
- [ ] **Set every record to "DNS only" (grey cloud).** Clear "Proxy imported DNS records" when importing.
- [ ] Before changing the nameservers, ask the ones Cloudflare assigned for every record and compare.
- [ ] DNSSEC is off at GoDaddy (it is today).
- [ ] SSL/TLS mode: Full.
- [ ] Turn off what Cloudflare adds to proxied sites by default. It changes pages or refuses clients
      that work today:
      - Security > Settings: Email Address Obfuscation (52 public pages contain an address), Browser
        Integrity Check (challenges API, webhook and MCP clients with unusual user agents), Bot Fight Mode.
      - Web Analytics: the automatic setup, which adds a script.
      - Speed > Settings: Rocket Loader. AI crawlers stay allowed, as today.
- [ ] Change the nameservers at GoDaddy. Wait until the zone is active and its Universal SSL
      certificate covers `durabull.io` and `*.durabull.io`.
- [ ] Send and receive a test email. Sites still come from Render.

## 4. Prepare production on Cloudflare

- [ ] Copy the production secrets with `node scripts/copy-secrets.ts <file> --env production` and
      check the names it did not copy. Enter the demo's two new Redis addresses by hand.
- [ ] Put both analytics IDs in `tooling/unified-app/.env.local`.
- [ ] Billing: `DURABULL_BILLING_ENFORCEMENT` is `on` at Render, and these queries return 0. If not,
      stop: plan limits would start to apply to somebody.

      ```sql
      SELECT count(*) FROM organization_entitlement WHERE migration_grant_expires_at > now();
      SELECT count(*) FROM organization_entitlement WHERE enforced = false;
      ```

- [ ] Take a database backup.
- [ ] Deploy without background jobs, which Render still runs:

      ```sh
      bun run deploy:cloudflare -- --env production --no-wait --var DURABULL_BACKGROUND_ENABLED:false --var DURABULL_DEMO_ENABLED:false
      ```

  No hostname is proxied yet, so this receives no traffic. The cron trigger starts the container
  within minutes. Note the version id it prints.

## 5. Cut over

1. [ ] `durabull.io`, then `www`: turn on the proxy (orange cloud). Check pages, search, video,
       `/documentation`, `/ui/` and analytics. The HTML must not contain `email-decode` or
       `cloudflareinsights`, and a request without a user agent must work. `curl https://durabull.io/__rollout/<version id>` must
       say `live` before going on: from then on the API is ready as well.
2. [ ] `app`: turn on the proxy. Check sign-in with password, Google and GitHub, an existing session,
       connections, MCP from a client, a Stripe webhook delivery, a Slack command and Linear.
3. [ ] Wait ten minutes, until Render's request log is quiet.
4. [ ] Suspend Render's **app**, demo workload and demo refresh job. Suspended services can be resumed.
5. [ ] Immediately deploy with background jobs and the demo:

       ```sh
       bun run deploy:cloudflare -- --env production --skip-stage
       ```

6. [ ] Change the demo organization's connection to `redis://default:<password>@127.0.0.1:6380`.
7. [ ] An alert fires and resolves; the demo dashboard shows moving queues.

Alerts pause for the minute between 4 and 5. No request is lost.

## 6. Going back

Before 5.4, remove the route or turn the hostname's proxy off. Nothing else has changed.

After 5.4, background jobs have to change hands again:

1. Stop the container and wait for it. The API answers 503 from here, the public site keeps working:

   ```sh
   bun run deploy:cloudflare -- --env production --skip-stage --var DURABULL_CONTAINER_FENCED:true
   curl -i https://app.durabull.io/api/health   # 503: the command returns after the container stopped
   ```

2. Resume Render's app and wait until its own `onrender.com` address is healthy.
3. Remove the three routes (*Workers & Pages → durabull-production → Settings → Domains & Routes*), or
   turn the proxy off for the hostnames.
4. Point the demo connection back at Render's Redis and resume the demo services.

Never restore a database backup to go back: both versions use the same schema, and a restore would
lose what users did since.

## 7. Retire Render

After at least a week without problems, and only on an explicit decision:

- [ ] Delete Render's services: app, docs site, demo Redis, demo workload, demo refresh job.
- [ ] Replace the three DNS records that still name Render: delete them and use
      `"custom_domain": true` for each hostname in `wrangler.jsonc`.
- [ ] Remove the migration ceiling from `scripts/build.ts`, which ships
      `20261124120000_remove_beta_transition`.
- [ ] Remove the Render deploy step from `docker-publish.yml`.
- [ ] Delete the test deployment, or keep it for trying out changes; it costs nothing while asleep.
