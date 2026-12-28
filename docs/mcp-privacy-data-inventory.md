# Plugin privacy data inventory

Reviewed October 9, 2026; activity log added December 26, 2026. Public policy: `https://durabull.io/privacy`, authored in
[`apps/web/src/marketing/pages/privacy.tsx`](../apps/web/src/marketing/pages/privacy.tsx). The plugin manifest already
uses this URL. This inventory records implementation evidence and deployment checks; it is
not a claim that the revised policy is live or that marketplace approval is guaranteed.

OpenAI's [plugin guidelines](https://developers.openai.com/plugins/plugin-guidelines) require a
published policy describing personal-data categories, purposes, recipients, retention, and user
controls. The [review requirements](https://developers.openai.com/plugins/deploy/app-review)
also identify undisclosed user-related tool outputs as a rejection reason.

## Current inputs and outputs

The canonical tool schemas are in
[`tool-catalog.ts`](../packages/mcp/src/tools/tool-catalog.ts). Resources and prompts use the same
authorized operational data. Recheck these catalogs whenever tools change.

| Tool family | Inputs | Data returned or changed |
| --- | --- | --- |
| `ping`, connection inventory and overview | No arguments, pagination, or connection ID | Service capabilities; authorized connection names, environments, prefixes, organization identity, queue and incident summaries |
| Queue inventory, detail, and metrics | Connection ID, queue name, pagination, time window | Queue names, counts, states, throughput, timing and worker/scheduler counts |
| Job list, search, detail, and failure explanation | Connection ID, queue name, job ID, status/name filters, pagination | IDs, names, states, options, payloads, progress, return values, attempts, timestamps, failure reasons and failure evidence |
| Job logs and stack traces | Connection ID, queue name, job ID, pagination | Worker-provided log lines and stack-trace text |
| Workers | Connection ID, optional queue name, pagination | Worker IDs, names, network addresses, age, idle time and queue association |
| Schedulers | Connection ID, queue name, scheduler ID, pagination | Job names, cron/interval, timezone, bounds, next run, counts, template payload and options |
| Redis health | Connection ID and time window | Memory, CPU, fragmentation, clients, evictions, errors, capacity and historical samples |
| Alert events, rules, and summaries | Connection ID, optional queue/job/status filters, event/rule IDs, pagination | Rule names and configuration, incident context, acknowledgements and timing, delivery status/errors, external issue links; rule outputs include routing targets, webhook URLs and destination/team/project IDs |
| Retry, promote, pause, resume | Connection ID, queue name, job ID where applicable | Update existing Redis records; workers may process the existing job payload; return operation/state results |
| Resolve, acknowledge, unacknowledge, snooze, unsnooze | Connection ID, event/rule ID, snooze minutes where applicable | Update incident/rule state and return operation results; existing integrations may synchronize incident changes |

Results reach the invoking MCP client and its provider, including OpenAI for ChatGPT/Codex.
[`register-tools.ts`](../packages/mcp/src/tools/register-tools.ts) also attaches sanitized arguments
to interactive view metadata. The application does not request full conversation history.
[`sanitize-output.ts`](../packages/mcp/src/safety/sanitize-output.ts) removes known secret keys
and credential patterns and bounds output; it does not guarantee removal of all personal data.
[`mcp-sanitize.ts`](../apps/api/src/mcp/tools/mcp-sanitize.ts) projects alert routing and delivery
data differently: rule routing can contain targets; delivery summaries omit their target.

## Other collected data and recipients

| Processing | Implementation evidence | Disclosure |
| --- | --- | --- |
| Accounts, organizations, credentials, sessions, OAuth clients/consent/tokens | `packages/auth/src/index.ts`; `packages/dal/src/db/schemas/{user,auth,organization,oauth-mcp,mcp-policy,redis-connection}/schema.ts` | Names, emails, profiles, roles, provider accounts, credentials, IP/user agent and permissions; identity and access management; Google/GitHub when chosen |
| MCP authorization audit | `apps/api/src/mcp/audit/mcp-audit.ts`; `apps/api/src/mcp/policy/mcp-policy-middleware.ts` | Timestamp, raw principal/org/connection IDs, correlation ID, operation/scopes, decision and SHA-256 input hash; for changing tools also the actor, client, connection and queue names and the job, event or rule ID; no durable raw argument/result archive |
| Organization activity log | `apps/api/src/activity/`; `packages/dal/src/db/schemas/activity/schema.ts` | Actor ID and name, source, action, outcome, connection/queue/item IDs and names (an invitation's item is the invited email address), counts, changed setting names. No IP address, user agent, payload, URL, secret or error text. Visible to organization owners and admins; MCP changes are read from the MCP audit, not copied |
| Sanitized product/MCP analytics | `packages/analytics/src/sanitizer.ts`; `packages/analytics/src/server/{capture,identifiers}.ts`; `apps/api/src/mcp/observability/` | Usage/outcomes/times/durations and permitted client metadata; anonymous telemetry uses hashed identifiers; the configured app PostHog project links authenticated MCP events to the same user and organization IDs as browser analytics, with hashed service-account identities; configured PostHog or self-hosted forwarding to Cloud (signed only when a collect secret is set); every event carries deployment, distribution, release channel and version, plus a daily `instance_active` heartbeat per install |
| Live demo analytics | `apps/api/src/demo/analytics.ts`; `packages/analytics/src/demo.ts`; [`docs/demo-analytics.md`](demo-analytics.md) | Visits, refusals, coarse actions, engaged minutes and whether the visitor's own agent was used, in the app PostHog project under the visitor's anonymous PostHog id. Never tool names, arguments, responses, tokens or typed text of a demo agent |
| Slack app analytics | `apps/api/src/lib/slack/analytics.ts`; `packages/analytics/src/sanitizer.ts`; [`docs/slack-analytics.md`](slack-analytics.md) | Coarse Slack usage and outcomes (commands, actions, alert posts, installs, link previews) with labels and counts only, never Slack workspace, channel, user or message ids, channel names or typed text. The app PostHog project links events to the same user and organization ids as browser analytics when a Slack user matches a member by email; unmatched Slack users and organization-level events use HMAC-hashed keys with person processing off. Self-hosted installs also send the anonymous copy. Matching a click or help request reads the Slack profile (cached for 5 minutes) only when analytics is on |
| Browser PostHog stream | `packages/analytics/src/client.ts`; `apps/web/src/routes/__root.tsx`; `apps/web/src/marketing/lib/site-analytics.ts` | Separate from sanitized telemetry: user name/email/ID/profile and organization identity, URLs/interactions, cookies/local storage and exception diagnostics; provider-controlled features may include replay |
| Website Google Analytics | `apps/web/src/marketing/lib/google-analytics.ts`; `apps/web/src/marketing/lib/site-analytics.ts` | Production only with configured measurement ID; browser analytics sent to Google |
| Notifications and issue integrations | `apps/api/src/lib/alert-notifier.ts`; `apps/api/src/lib/alert-webhook-payload.ts`; `packages/email/` | Configured recipients, Resend, webhook operators, PagerDuty (`apps/api/src/lib/pagerduty/`; no job failure reason) and Linear receive email/incident/issue data |
| Weekly summary email | `apps/api/src/lib/weekly-email.ts`; `apps/api/src/lib/weekly-email-report.ts`; `packages/email/` | Only with `DURABULL_WEEKLY_EMAIL_ENABLED=true`. Resend receives the addresses of owners and admins, organization, connection and queue names, job and incident counts. No job data, no Redis address |
| Infrastructure, support and backups | Deployment/provider configuration and support process | Recipient categories disclosed; provider retention and processing locations require operational verification, not inference from code |

The sanitized stream's exclusions must never be presented as exclusions from browser analytics,
the application database, hosting logs, support communications, or authorized tool results.
Production sanitized telemetry has no product-level opt-out. Self-hosted forwarding needs no
configuration; batches are HMAC-signed only when `DURABULL_TELEMETRY_COLLECT_SECRET` is set. An optional PostHog project does not disable the sanitized stream.

## Retention evidence

| Data | Current behavior | Evidence |
| --- | --- | --- |
| Account, organization and connection settings | Persist until removed; no age-based expiry | DAL schemas and deletion routes |
| Login sessions | 7-day expiry, renewal with use; 5-minute cookie cache. Expiry is not necessarily physical deletion | `packages/auth/src/index.ts` |
| OAuth tokens and consent | Stored token expiry; consent/client records persist until removed | OAuth schema and auth configuration |
| Original jobs, logs, results and schedules | Customer's Redis/BullMQ retention; MCP reads do not create a separate durable result archive | MCP handlers; customer BullMQ configuration |
| Redis health history | Default 30 days, configurable 1–30; periodic bounded cleanup | `apps/api/src/lib/redis-health-history.ts`; `redis-health-cleanup.ts` |
| Queue history (counts and ages per queue, under a hash of its name; the name of the last recorded queue, `sampled_through`, when not all are recorded; a hash of the Redis host, database and prefix; no job data) | Same retention as Redis health history; five-minute rows for 27 hours, hourly rows after that; deleted with the connection | `apps/api/src/lib/queue-history.ts`; `redis-health-cleanup.ts` |
| Non-firing alert events and deliveries | Eligible after 90 days from `firedAt`; pending Linear sync exceptions up to 365 days; open incidents retained; cleanup periodic | `apps/api/src/lib/alert-monitor.ts`; `packages/dal/src/repositories/alert-event.ts`; alert-delivery cascade schema |
| Completed Linear resolution deduplication | Eligible after 365 days | Alert monitor and Linear issue resolution repository |
| Weekly summary: opt-out (user ID, date) | Until the person turns the summary on again; deleted with the account | `packages/dal/src/db/schemas/weekly-email/schema.ts` |
| Weekly summary: deliveries (organization ID, user ID, week, status; no address) | Deleted by the hourly cleanup 60 days after the start of the week, also while the summary is off; deleted with the account or organization | `apps/api/src/lib/weekly-email.ts`; `redis-health-cleanup.ts` |
| MCP audit | No automatic expiry or account-deletion cascade | `packages/dal/src/db/schemas/mcp-policy/schema.ts`; MCP policy repository |
| Organization activity log | 90 days, `DURABULL_ACTIVITY_RETENTION_DAYS` 1–730; hourly bounded cleanup; cascades with the organization; names outlive the person or connection they describe | `apps/api/src/activity/retention.ts`; `packages/dal/src/repositories/activity.ts` |
| Analytics, hosting logs, support, backups | No maximum enforced by application; operator/provider-managed expiry or manual deletion | Provider settings and support process must be confirmed |
| Client/provider copies | Controlled by receiving service; disconnect does not delete history | Recipient settings |

Fulfilling a verified deletion request for a person: their name and email also occur in
`organization_activity` (`actor_name`, `target_name`) and `mcp_audit_event` (`actor_name`). Clear the
names and keep the entries, for example:

```sql
UPDATE organization_activity SET actor_name = 'Deleted user' WHERE actor_id = '<user id>';
UPDATE organization_activity SET target_name = 'Deleted user'
  WHERE action LIKE 'team.%' AND (target_id = '<user id>' OR target_name IN ('<name>', '<email>'));
UPDATE mcp_audit_event SET actor_name = 'Deleted user' WHERE principal_id = '<user id>';
```

Do not replace these behaviors with invented fixed deletion deadlines. Cleanup windows are
eligibility thresholds, not guaranteed exact erasure times. If Cloud has established provider
retention periods, publish those specific periods after confirming them and their exceptions.

## Local validation

- Production docs static export and the bundled UI catalog build passed, including Next.js
  type validation. The separate docs typecheck also passed.
- Biome and `git diff --check` passed. React Doctor reported 100/100 with no findings for the
  changed docs page.
- The exported HTML contains all nine policy sections, matching contents links, eight retention
  categories, the revision date, and named recipients without executing JavaScript. The
  manifest's privacy URL matches the public policy URL.
- Browser inspection at 390px verified contents navigation and the retention table; the page
  and table fit the viewport without horizontal overflow.
- A live fetch of `https://durabull.io/privacy` on October 9, 2026 still showed the previous beta
  summary. Production publication remains a separate deployment step.

## Resubmission checks

- Confirm the Cloud hosting/storage/support providers, processing locations, analytics and
  replay settings, log and backup retention, and the operational process for verified privacy
  requests. Update the public policy if configured retention is more specific than the
  application behavior above.
- Deploy the docs site containing this change through the normal release process. Check
  `https://durabull.io/privacy` without signing in, including on mobile and with JavaScript
  disabled. Confirm the October 9, 2026 date and all nine policy sections appear.
- Verify the public manifest/submission still uses that exact HTTPS privacy URL, and that the
  consent and setup permissions remain consistent with the disclosed read/write behavior.
- In the submission release notes, describe the expanded policy: data categories and purposes,
  current tool inputs/outputs, OpenAI and other recipients, retention and its exceptions, and
  user controls. Submit only after the public page reflects the reviewed production behavior.

Suggested review note after publication:

> We expanded the privacy policy at https://durabull.io/privacy to disclose account and OAuth
> data, current BullMQ/Redis tool inputs and outputs, job content and alert routing, usage and
> browser analytics, recipients including OpenAI and configured providers, storage-specific
> retention, and access, revocation, correction, export, and deletion controls.
