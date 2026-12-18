# Consolidate Durabull into one full-stack application

The end goal is one deployed application and one Cloudflare deployment command. Preserve
production URLs and behavior, target $25/month hosting, and keep Render production until
explicit cutover review. No permanent staging deployment or new database provider is needed;
verification in this stage uses local Docker. The fleet demo workload is outside the goal.

## This PR: runtime consolidation

One Bun process serves the Start public site, dashboard and native API. It uses the current
production public source, not the user's uncommitted landing prototype. Public components
still live under `apps/docs` and are imported through temporary build-time adapters.
Existing Render, SPA, desktop and self-hosted entrypoints remain available for rollback.

Retain meaningful local integration tests, shutdown draining and schema compatibility.
Remove abandoned native Workers adapters and live deployment/provisioning scripts from
this PR. The previous investigation and original prototype are archived locally; neither
is published with this change. No production infrastructure is changed.

## Next PR

[Finish source/build/deployment unification](issues/01-finish-unification.md). This PR is
an intentionally reviewable checkpoint, not a claim that Cloudflare deployment is complete.
See [verification](verification.md) and [rollback](rollback.md).
