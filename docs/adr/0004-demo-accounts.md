# ADR-0004: Demo accounts for visitors of the public site

Status: Accepted · 2026-12-27 · Off by default. `DURABULL_DEMO_HOST` names the hostname that turns it on

## Context

The demo used to be a worker and a Key Value instance of their own at Render. They cost money every month, had
to be deployed apart from the application, and showed one shared state to everybody. What replaced them runs in
the visitor's browser (`/~demo`): safe and free, but the API, MCP and the jobs are imitated there.

Visitors should be able to use the real product from the landing page, without signing up. Production is one
container with 0.5 CPU and 512 MB, and it stays the only thing that is deployed.

## Decision

1. **A visit borrows an account in the running server.** `POST /api/demo/start` creates an organization, an
   admin user and a connection in the normal database, fills a KV database with jobs, and starts workers for them.
   There are ten places. A visit ends 30 minutes after the last use, after 2 hours, or when the visitor starts over
   or leaves. Then its jobs, keys and rows are deleted. Nothing is reset, because nothing is used twice.
2. **One KV store, as a child process.** The server starts `valkey-server` itself. It has no TCP port, only a socket
   file, at most 64 MB, a new password at every start, and an empty environment. It writes nothing to disk. Each visit
   gets a numbered database and an ACL user that can only touch keys with the prefix of the visit.
3. **A hostname of its own decides who somebody is.** On the demo hostname only the cookie or agent token of a demo
   visit counts. On every other hostname those are worth nothing. So a mistake in one place does not turn a visitor into
   a customer, or the other way round.
4. **A list of what is allowed.** `apps/api/src/demo/gate.ts` names every method and path a visitor may use. A route
   that is added later stays closed until somebody adds it. Billing, invitations, integrations, connections and
   destinations are not on it.
5. **Nothing leaves the server.** Alert emails and webhooks of demo accounts are recorded as simulated and never sent.
   Demo accounts are left out of billing, the weekly email and analytics.
6. **Customers come first.** Nobody new is let in above 70 % of the memory or when the server answers 120 ms late.
   Above 85 % all visits end. Whoever is not let in gets the demo in the browser.
7. **Who has which account is only in memory.** During a deploy the old and the new server share the database, so
   identifiers are random and never shared. A visit ends with its server. Rows of a server that crashed are removed
   by the next one, at the latest 2 hours and 25 minutes after they were made.

## What stands between a visitor and everybody else

| Attempt | What stops it |
| --- | --- |
| Ask for the connection of somebody else | The gate compares it with the visit's own and says the same whether it exists or not; then the usual check of the organization |
| Use a demo cookie or token on the application | It is only looked up on the demo hostname |
| Read keys of another demo account | The ACL user of the visit, enforced by the store |
| Reach the store through a customer's connection | It has no port, and addresses of socket files are refused for all connections |
| Make the server call another server | No allowed route does so; deliveries are simulated |
| Read secrets through the store | It is started without the environment, and the server's memory is closed to other processes of the same user |
| Fill the memory | 8 KB per change, 2 MB per visit, 1,500 jobs, 40 rules and schedules, 4,000 keys; then the limit of the store |
| Take all accounts | Three at a time per address, and a limit on how often it can start one |
| Start visits from another site | `Origin` is checked |

`break-in.valkey.test.ts` and `visit.valkey.test.ts` try these against a real store. CI fails if it is missing.

## Measured

The finished image, limited to 0.5 CPU and 512 MB, with an empty PostgreSQL next to it, on a Mac that emulates the
processor. Ten visitors click through the dashboard, add jobs and retry them, in one run for 100 seconds and in another
for 60, 2,298 requests in all:

| | |
| --- | --- |
| Memory of the container without visits | 94 MB |
| Highest with ten visits | 203 and 192 MB |
| CPU, where 50 % of a core is all there is | 24 and 27 % on average, 50 % at most |
| Opening an account | 214 to 610 ms |
| Requests of visitors | 6 ms in the middle, 21 ms for 95 %, 156 ms at most |
| Requests from outside the demo meanwhile | 1 ms in the middle, 2 and 7 ms for 95 %, 66 ms at most |

Production has customers, so it starts higher. It was not measured there, nor together with private connectors under
attack (ADR-0003). That is what the limits in 6 are for.

## Considered and rejected

- **A second process of Durabull for the demo.** Simpler to separate, but it takes about 100 MB more and is a second
  thing to run.
- **Ten permanent accounts that are reset.** A reset has to find everything a visitor changed. Deleting an account does
  not, and two servers can overlap without agreeing on who has which one.
- **Redis imitated in memory.** BullMQ depends on scripts, blocking commands and streams. What visitors see would
  be the imitation.
- **The application's hostname.** One cookie jar and one session for both kinds of account.

## Consequences

- The image contains Valkey (BSD licence), pinned by digest.
- Demo organizations are rows among those of customers. Whatever counts or loops over organizations has to leave them
  out: `isDemoAccountId` in `@durabull/utils`.
- A new feature is invisible or refused in the demo until its routes are added to the list.
- A deploy or a crash ends all visits. Visitors see "This demo has ended" and can start another.
