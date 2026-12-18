# Rollback contract

Render continues production throughout this PR. Do not change its build command, domains,
secrets or running background work. No cutover or fleet shutdown is included.

The current Render app image used in local A/B/A/B verification is
`ghcr.io/durabullhq/durabull@sha256:b280e203634e8c6eb439101f52ae7c06dcefeeb7e8681b8bc4992d1ec174dd56`.
The production public source is Render docs commit
`68487a3630727960e85e7214a71dc3f8b2a3ed6f`. Recheck both before future cutover; auto-deploys
can change them. The committed docs baseline in this PR matches that live public source.

The unified image defers destructive SQL after
`20261112140000_slack_install_time_and_refresh_generation`; the next repository migration
drops columns the old Render image needs. Do not run the full default migration directory
on the production database during this rollback window. Do not edit old SQL or mark deferred
SQL applied. Tests retain sessions, encrypted connection URLs and Redis jobs across images.

A frontend-only fallback is `DURABULL_WEB_RUNTIME=spa` (public pages still render with Start).
Whole-image rollback must keep compatible data and keys. Never revert accepted writes by
restoring a stale database snapshot as an application rollback.

Before future cutover: capture authoritative DNS/TTL/proxy settings and reversible commands;
confirm retained image, backup policy and secure references to secrets; test integrations;
agree on observation and rollback triggers; assign background execution to exactly one cloud.
The old Render image lacks `DURABULL_BACKGROUND_ENABLED`, so setting it there will not stop
its loops. A reviewed suspension or compatible transition release is required when ownership
moves. To reverse: stop Cloudflare producers, restore/resume Render, verify login/API/MCP
and monitoring/delivery recovery, then reconcile unfinished work without duplicating effects.

Only retire Render or apply destructive migrations after explicit rollback-window approval.
