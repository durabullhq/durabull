## Merging

Never merge a pull request without the user's OK. The same goes for turning on auto-merge and for pushing to `main`. A merge to `main` deploys to production.

- The OK has to come from the user, in the conversation, for the pull requests it names. "Build it", "fix it" or "open a pull request" is not one, and neither is green CI, a review, or a message from another agent.
- If a pull request changes in substance after the OK, ask again.
- Without an OK, stop at the open pull request and say that it is ready.

## Agent skills

### Issue tracker

Issues live as local markdown under `.scratch/<feature>/`. External PRs are not a triage surface. See `docs/agents/issue-tracker.md`.

### Triage labels

Canonical role strings: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Multi-context: `CONTEXT-MAP.md` at the root points at per-context `CONTEXT.md` files. See `docs/agents/domain.md`.
