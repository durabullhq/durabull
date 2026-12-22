# Verification

The first sections ran locally, on throwaway databases. Render, DNS and production data were not
touched. Containers ran as `linux/amd64` under emulation on an ARM Mac.

## Regression

| Check | Result |
| --- | --- |
| API, data layer, packages and dashboard unit tests on Bun 1.5.0 | 1,491 passed |
| Dashboard end-to-end tests | 55 passed |
| Authless end-to-end tests | 12 passed |
| `/ui/` catalog hosting tests | 2 passed |
| Self-hosted Docker image smoke test | passed |
| Lint, format, type checks of all packages | passed |
| Render's image and the new one, A/B/A/B on the same database | sessions, encrypted connections, jobs, alerts kept every time |
| Browser proof on the new image | sign-in, setup, 19 dashboard pages, sign-out, mobile; no browser errors |

## The public site against production

- 143 production addresses were recorded before the change. Status, title, description, canonical
  address and first heading are the same, except for the differences listed below.
- All 95 pages keep every visible word and link; ten differ in the form of a link or in text that
  describes this repository.
- All 95 pages were opened in a browser with and without a trailing slash (189 addresses): no
  script errors and no failed requests.

Intended differences:

| Address | Render | Cloudflare |
| --- | --- | --- |
| Unknown pages | plain 404 page | designed 404 page |
| `/ui` | 200, but its scripts fail to load | redirects to `/ui/` |
| `/v2/`, a retired preview | 200 | redirects to `/` |
| `/404` | 200 | 404 |
| Missing `/assets/*` on the dashboard | HTML with status 200 | 404 |
| Unknown `/api/*` and `/.well-known/*` | HTML with status 200 | 404 |

## Behaviour in Cloudflare's local runtime

`wrangler dev` with the real Worker, Durable Object and container:

| Event, with requests arriving continuously | Result |
| --- | --- |
| First start, including all migrations on an empty database | 2.7 s |
| Container killed | no failed request, slowest 1.5 s |
| Container killed without any traffic | restarted on its own |
| Fenced for a rollback | container stops and stays stopped, public site keeps working |
| Unfenced | answers after 2 s |

## On Cloudflare

A test deployment on workers.dev, without access to any real data:

| Check | Result |
| --- | --- |
| Public pages, with and without a trailing slash, in a browser | 189 addresses, no errors |
| Container with 0.5 vCPU and 512 MiB | accepted and started |
| Required settings missing | container not started, 503 in 0.2 s, log names the settings |
| Database unreachable | three tries, then 503 in 0.2 s, new tries on their own |

With read access to the production database, and requests arriving continuously (a third each of
reads, writes that are refused, and pages):

| Event | Result |
| --- | --- |
| New release | live after 6 s, none of 586 requests failed |
| Release that cannot start | deploy command fails after 76 s, none of 766 requests failed |
| Going back to an earlier version | live after 63 s, none of 855 requests failed |
| Fenced | API 503, dashboard and public pages keep working |
| Object that has newer code than its container | can restart the older image |

## Distance to the database

The first test container was created in Dallas, about 60 ms from the database in us-west-2, which
made every query slow. Among 16 candidates for a slot, two were in Seattle (10 to 12 ms), the others
in San Jose (22 to 40 ms), Los Angeles (33 to 37 ms) and Dallas (56 to 72 ms).

What 10 ms cost, measured with an artificial delay between the container and PostgreSQL:

| Request | Queries | Next to the database | 10 ms away |
| --- | --- | --- | --- |
| Session, billing | 0 | 1 to 2 ms | 1 ms |
| Connections, one queue | 1 | 5 to 6 ms | 15 to 16 ms |
| Queue list | 3 | 12 ms | 45 ms |

From a computer on the West Coast, alternating between both platforms, 60 requests each:

| Request | Render | Cloudflare |
| --- | --- | --- |
| No query | 29 ms | 34 ms |
| One query | 34 ms | 41 ms |

## Size

| | Before | After |
| --- | --- | --- |
| Image | 2.15 GB | 92 MB |
| Memory after the same test run | 417 MiB | 82 MiB |
| Memory with the demo running | separate services | 151 MiB |
| Average CPU, without and with the demo | not measured | 0.003 and 0.017 vCPU |
| Ready after start (Render's current image / new image) | 3.5 to 4.0 s with 1 vCPU | 2.4 s with 0.5 vCPU |

## Not proven yet

Only a real deployment can show these; the [runbook](rollback.md) checks each one before users move:

1. Reaching PostgreSQL and customers' Redis servers from Cloudflare, and the latency.
2. Memory and CPU at 0.5 vCPU and 512 MiB with real data.
3. Callbacks and webhooks from Google, GitHub, Slack, Linear and Stripe.
4. CPU use under real traffic, which decides the final cost.
5. Bun's ahead-of-time compiler is marked experimental. If it ever causes trouble, replace
   `bun compile` with `bun build --compile` in the `Dockerfile`: the same executable without
   ahead-of-time compilation. It needs more memory, but fits as well.
