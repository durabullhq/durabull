# ADR-0004: Demo accounts for visitors of the public site

Status: Accepted · 2026-12-27 · Off by default. `DURABULL_DEMO_HOST` names the hostname that turns it on

## Context

The demo used to be a worker and a Key Value instance of their own at Render. They cost money every month, had
to be deployed apart from the application, and showed one shared state to everybody. What replaced them runs in
the visitor's browser (`/~demo`): safe and free, but the API, MCP and the jobs are imitated there.

Visitors should be able to use the real product from the landing page, without signing up. Production is one
container with 0.5 CPU and 512 MB, and it stays the only thing that is deployed.

## Decision

1. **A visit borrows an account in the running server.** `POST /api/demo/start` creates an organization, four
   users (the visitor is an admin, the others are made-up colleagues) and a connection in the normal database, fills a KV database with jobs, and starts workers for them.
   There are ten places. A visit ends 30 minutes after the last use, after 2 hours, or when the visitor starts over
   or leaves. Then its jobs, keys and rows are deleted. Nothing is reset, because nothing is used twice.
2. **One KV store, as a child process.** The server starts `valkey-server` itself. It has no TCP port, only a socket
   file that belongs to the user of the server, a new password at every start, and an empty environment. It stores at
   most 64 MB (the process takes up to about 75) and writes nothing to disk. Each visit gets a numbered database and an
   ACL user with a random password, which can only select that database and only touch keys with the prefix of the visit.
   The path and the passwords exist only in memory. The address in the database is a placeholder,
   `redis://durabull-demo.invalid/…`, that leads nowhere.
3. **A hostname of its own decides who somebody is.** On the demo hostname only the cookie or agent token of a demo
   visit counts. On every other hostname those are worth nothing. So a mistake in one place does not turn a visitor into
   a customer, or the other way round.
4. **A list of what is allowed.** `apps/api/src/demo/gate.ts` names every method and path a visitor may use, and
   every MCP tool. What is added later stays closed until somebody adds it there. Billing, invitations and secrets are
   not on it. Members, connections, destinations and integrations can be read, not changed.
5. **Nothing leaves the server.** Alert emails and webhooks of demo accounts are recorded as simulated and never sent.
   Demo accounts are left out of billing, the weekly email and the numbers about customers. Visits are counted
   apart from those, under the anonymous id the visitor has on the public site (`docs/demo-analytics.md`).
6. **Customers come first.** Four requests of all visits together are answered at a time; the others wait. The alert
   monitor polls demo accounts after the customers and apart from them, one queue at a time. A demo store that
   answers is no proof that this server reaches anybody else, so it does not count there. Where work of all
   organizations waits in one line (alerts to send, incidents and issues to close, rules to delete), that of customers
   goes first, however old the other is: `customersFirst` in `packages/dal`. Nobody new is let in above 70 % of the
   memory, or while the event loop is 120 ms behind on average. All visits end above 85 %, or when it is 500 ms
   behind. Whoever is not let in gets the demo in the browser.
7. **Who has which account is only in memory.** During a deploy the old and the new server share the database, so
   identifiers are random and never shared. A visit ends with its server. Rows of a server that crashed are removed
   by the next one, at the latest 2 hours and 25 minutes after they were made.

## What stands between a visitor and everybody else

| Attempt | What stops it |
| --- | --- |
| Ask for the connection of somebody else | The gate compares it with the visit's own and says the same whether it exists or not; then the usual check of the organization |
| Use a demo cookie or token on the application | It is only looked up on the demo hostname |
| Find out how the store is reached | No answer contains the path or a password: a test asks every allowed route and every MCP tool, and searches the database |
| Use such a password anyway | There is no port to connect to. Only the process of the server can open the socket |
| Read keys of another demo account | The ACL user of the visit, enforced by the store: its own database and its own prefix |
| Reach the store through a customer's connection | It has no port, and addresses of socket files are refused for all connections |
| Make the server call another server | No allowed route does so; deliveries are simulated |
| Read secrets through the store | It is started without the environment, and the server's memory is closed to other processes of the same user |
| Fill the memory | 8 KB per change, 2 MB and 1,500 jobs per visit, 40 rules and schedules, 100 finished jobs that a schedule may keep. A visit ends when it has more than 4,000 keys, and the one that has sent the most in changes ends when the store is 80 % full |
| Fill the database, or keep the alerts of customers waiting | 300 incidents per visit and 25 for each queue, rule and minute. Customers go first in every line |
| Block the server with a schedule | Its next date is looked for step by step. One that skips months, or never comes, takes a hundred times as long and is refused |
| Keep the server busy | 200 reads and then 2.5 a second, 30 changes and then one every two seconds. Searches and large answers count for more |
| Make the server remember made-up queues | Only the nine queues of the shop exist |
| Take all accounts | Three at a time per address (per /64 for IPv6), and a limit on how often it can start one |
| Start visits from another site | `Origin` is checked |

`break-in.valkey.test.ts` and `visit.valkey.test.ts` try these against a real store. CI fails if it is missing.

## Measured

The finished image, limited to 0.5 CPU and 512 MB, with an empty PostgreSQL next to it, on a Mac that emulates the
processor. Ten visits at a time, seven seconds for each row. "Customers" are requests to the application meanwhile, in
milliseconds:

| What the ten visitors do | Customers: middle | 95 % | At most |
| --- | --- | --- | --- |
| Nothing | 1 | 3 | 9 |
| Click around and add jobs | 1 | 2 | 57 |
| Ask for the largest answers, five at once each | 2 | 55 | 62 |
| Ask for all metrics, five at once each | 1 | 25 | 56 |
| Let agents search, five at once each | 1 | 4 | 29 |
| Add large jobs and empty queues, three at once each | 1 | 6 | 59 |
| Open accounts and leave them, from many addresses | 46 | 67 | 78 |

No request of a customer failed. The container used 103 MB without visits and 240 MB at most. Opening an account took
290 ms in the middle and 518 ms at most.

With every limit used up by all ten, the store was full. The two that had stored the most lost their accounts within two
checks (30 seconds), and the others went on.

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

- The image contains Valkey (BSD licence), pinned by digest. It runs next to the data of customers, so its security
  updates matter: raise the version in `tooling/unified-app/Dockerfile` when one appears.
- Twenty accounts at most. Each holds eleven connections to the store, which accepts 400.
- The WebSocket of private connectors (ADR-0003) is accepted before the gate, on the demo hostname too. It takes the
  credential of a connector, which no demo account can have.
- Failed jobs that a visitor retries always succeed, so that the retry has a visible effect.
- What `CLIENT LIST` says about a socket is shown as "local socket" to everybody, also where people run Durabull
  themselves and connect through one.
- Demo organizations are rows among those of customers. Whatever counts or loops over organizations has to leave them
  out: `isDemoAccountId` in `@durabull/utils`. Whatever takes the oldest first from all of them needs `customersFirst`.
- A release that does not know demo accounts would send their alerts. `tooling/unified-app/RENDER.md` says what to do
  before switching them on and before going back.
- A new feature is invisible or refused in the demo until its routes are added to the list.
- A deploy or a crash ends all visits. Visitors see "This demo has ended" and can start another.
