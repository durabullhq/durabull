# Consolidation verification

This checkpoint uses local Docker; no permanent staging environment or cloud provisioning
is included. Render still serves production. Local tests cannot establish production cloud
network reachability, live provider callbacks, cloud latency or measured monthly cost.

## Earlier migration evidence

Before cleanup: dashboard 428 tests, docs 33 tests, billing 36 tests, background/alert/telemetry
38 tests, unified routing 4 tests, and desktop launcher 7 tests passed. Browser checks covered
public desktop/mobile/reduced-motion/search, 98-page metadata parity with the Next export,
authenticated dashboard deep links, authless mode and staged Electron. Native backend behavior
also passed a previously authorized Cloudflare Containers proof, whose resources were removed.
These earlier results are historical evidence, not a substitute for the cleaned PR checks below.

The exact live Render docs commit matched the committed source. The uncommitted landing
prototype in the original checkout was preserved and excluded from this branch.

## Cleaned PR checks

Rebased onto main `1c2e782` and reran locally:

- Frozen-lockfile dependency installation: passed.
- Repository lint and formatting: 13 tasks passed each.
- Repository type checking: all 14 tasks passed, including Storybook's public-source aliases.
- Dashboard: **447 tests / 69 files passed**.
- API: **626 tests / 63 files, 3,912 assertions passed**, with isolated test configuration.
- Docs + unified routing + shutdown drain: **39 tests / 588 assertions passed**.
- `bun run build:unified`: SPA, Start client/server/types and Linux AMD64 image passed.
- Local Docker A/B/A/B: exact Render baseline ↔ consolidated image, shared disposable
  external PostgreSQL/Redis, sessions/encrypted connections/jobs and legacy schema retained.
- Browser against the consolidated Docker image: login/logout, organization/Redis/job setup,
  19 dashboard deep links, refresh, public pages, mobile/reduced-motion layout; no page exceptions.
- Original checkout's landing prototype hashes unchanged. Owned Docker fixtures removed.

No Cloudflare resources, subscriptions, persistent credentials, production routing or Render
settings were changed. Remote CI runs when the draft PR is published; these are local results.

## Limits and next stage

The current public source still belongs to the docs workspace and is adapted at build time;
source/build unification is the next issue. No live cutover is authorized. Keep rollback-compatible
schema and transfer background ownership once when cutover is eventually reviewed.

The Electron smoke test used an ephemeral MCP bearer token required by production authless
mode; it does not prove default configuration without that token or signed installer builds.
