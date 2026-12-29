import type { Release } from '@/marketing/lib/releases'

const url = (tag: string) => `https://github.com/durabullhq/durabull/releases/tag/${tag}`

/** One release with written notes, one as Release Please writes it, one with a plain commit list. */
export const releases: Release[] = [
  {
    tag: 'v2.2.0',
    publishedAt: '2026-10-20T09:00:00Z',
    url: url('v2.2.0'),
    notes: `Better alerting and a read-only role.

## Highlights

**Alerts**
- New rules for missing workers and growing backlogs (#220)
- PagerDuty as an alert destination (#218)

## Before you upgrade

- **Back up your database.** Migrations run on first start.
- Set \`DURABULL_QUEUE_HISTORY_ENABLED=false\` to turn queue history off.`,
  },
  {
    tag: 'v2.1.0',
    publishedAt: '2026-10-13T09:00:00Z',
    url: url('v2.1.0'),
    notes: `## [2.1.0](https://github.com/durabullhq/durabull/compare/v2.0.0...v2.1.0) (2026-10-13)

### Features

* **queues:** flow controls for concurrency and rate limits ([#193](https://github.com/durabullhq/durabull/issues/193)) ([a7b62de](https://github.com/durabullhq/durabull/commit/a7b62dee))

### Fixes

* **web:** keep the filter when a queue is opened ([#190](https://github.com/durabullhq/durabull/issues/190))`,
  },
  {
    tag: 'v2.0.0',
    publishedAt: '2026-10-06T09:00:00Z',
    url: url('v2.0.0'),
    notes: '* feat(slack): direct install URL (#191) (1a960e2)',
  },
]
