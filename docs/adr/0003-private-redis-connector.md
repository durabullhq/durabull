# ADR-0003: Private Redis connector

Status: Accepted · 2026-12-26 · Off by default (`DURABULL_CONNECTOR_ENABLED`)

## Context

Durabull Cloud dials a customer's Redis over the internet. Teams whose Redis is only reachable inside
a private network cannot use it. They can run something next to Redis that dials out.

Production is one container with 0.5 CPU and 512 MB behind a proxy. Every deploy runs the old and the
new release side by side for about 80 seconds, and only one of them runs the background jobs.

## Decision

1. **A stream-multiplexing tunnel.** The connector (`packages/redis-connector`) opens one WebSocket to
   `/api/connector/v1/connect`. Durabull asks it to open streams; each stream is one TCP connection to
   Redis. The `OPEN` frame carries **no address**: the target comes only from the connector's own
   configuration, so neither a user nor a compromised Durabull can point it at another
   host. Redis itself can still be told to connect elsewhere (`MIGRATE`, `REPLICAOF`) if its user may do
   that; see the threat model.
2. **Credentials stay with the customer.** The connector does TLS, `AUTH` and `SELECT` itself and
   reports a stream as open only after Redis answered. Durabull never receives the Redis URL.
3. **ioredis `Connector`, not a loopback port.** `getRedis()` passes ioredis a `Connector` whose
   `connect()` returns a `Duplex` over the tunnel. `duplicate()` copies the options, so clients BullMQ
   derives, blocking ones included, use the tunnel as well. A loopback listener would be reachable by
   any code on the machine.
4. **The URL is the kind.** Such a connection stores the fixed, encrypted URL
   `redis://connector.invalid:1` in the existing `redis_connection` table. Plan limits, prefixes,
   alert rules, disabling and deletion therefore work unchanged. Which tunnel to use comes from the
   connection's id, never from the URL. A previous release sees a host that cannot resolve (`.invalid`
   is reserved by RFC 2606) and reports the connection as unreachable. It opens no socket.
5. **One token, one connection.** `dbrc_<connection id>_<256 random bits>`. Only the SHA-256 of the
   secret is stored, compared in constant time, before the upgrade completes. Owners and admins create,
   rotate and revoke. Each of these ends the live sockets.
6. **Request and reply only.** The server accepts a reply only while a command is outstanding and
   parses reply headers to bound them. Pub/sub and `MONITOR` are refused by that rule. Durabull uses
   neither, nor `Worker` or `QueueEvents`. RESP3 is not supported, because ioredis speaks RESP2.
7. **At most once.** ioredis repeats commands that had no reply when a connection ends. Redis may have
   run them already, which added one job twice. So when a tunnel, or the Redis connection behind it, ends
   with a command unanswered, that client is closed and the command fails. The next request gets a new
   client. The `Connector` itself refuses to reconnect in that case, so it also holds for clients made with
   `duplicate()`.
8. **No runtime dependencies in the connector.** The WebSocket client is about 200 lines on
   `node:net` and `node:tls`, because Node 20 has no built-in client, Bun replaces the `ws` package with
   its own, and real backpressure needs `pause()` on the socket.
9. **Every plan.** A connector connection uses one connection slot like any other.

## Protocol, version 1

One binary WebSocket message is one frame: type (1 byte), stream id (4 bytes, big endian), payload.

| Type | Direction | Payload |
| --- | --- | --- |
| 1 `OPEN` | server → connector | none |
| 2 `OPENED` | connector → server | none |
| 3 `DATA` | both | 1 to 32,768 bytes |
| 4 `WINDOW` | both | bytes consumed, 4 bytes |
| 5 `CLOSE` | both | reason code, 1 byte |
| 6 `WELCOME` | server → connector | `{"instance"}` |
| 7 `PEERS` | server → connector | `{"instances"}` |
| 8 `DRAIN` | server → connector | none |

Each direction of a stream starts with 256 KiB of credit. `WINDOW` returns what the receiver really
consumed. The version is in the path and in the header `X-Durabull-Connector-Protocol`. An
unsupported one gets `426` with a sentence the connector prints.

## Deploys

Background jobs run on the old release until it stops, while the proxy already sends requests to the
new one. Both need the tunnel, so **a connector holds one socket per running instance**:

1. Each instance keeps a row in `connector_instance`. An instance with sockets reads the other rows
   every five seconds and sends their ids as `PEERS`.
2. The connector dials until it reaches each named instance. It sends the ids it already has in
   `X-Durabull-Connector-Have`; an instance that finds itself there answers `409` and costs no socket.
3. On `SIGTERM` the old instance sends `DRAIN`, accepts no new sockets, and keeps existing ones until
   its background work has ended.
4. For its first 90 seconds, or 15 seconds after losing a socket, an instance lets a request wait up
   to five seconds for the connector instead of failing at once.

Without a socket `getRedis()` throws `RedisUnavailableError`, exactly like a dead host. The alert
monitor then evaluates nothing and stores nothing. It never sees an empty queue.

Token and access changes close local sockets at once. The change also raises a counter in every
`connector_instance` row, which others read within five seconds. If that check fails it is
repeated five seconds later. A login that overlaps any change, made here or read from the counter, is
closed before it is used, and tries again. Every minute each instance checks its
sockets against the database, which also covers paths without a hook, such as deleting an organization.

## Limits

| What | Limit |
| --- | --- |
| Sockets per instance | 1,000 |
| Sockets per connection | 4; the oldest is replaced |
| Streams per socket | 8. The connector allows 16 Redis connections, including ones being opened or closed |
| Frame | 32 KiB payload |
| Unsent data | 8 MiB per stream, 8 MiB per socket, 32 MiB per process for both together. A write counts at least 512 bytes |
| One Redis reply | 32 MiB, counting 128 bytes of overhead per element, 1 KiB per error, at least 512 bytes per frame, and an unfinished line again with every frame that continues it |
| Replies in progress or unread | 48 MiB per stream, 64 MiB per process |
| Over a limit per process | the organization that uses the most loses its largest stream or socket |
| Time for all replies to commands sent together | 5 minutes: 32 MiB need 0.9 Mbit/s, 5 MiB 140 kbit/s, 1 MiB 28 kbit/s |
| Frames, pings and pongs | 5,000 per second, burst 50,000 |
| Connect attempts | burst 30 then one every 2 s per address; burst 10 then one every 5 s per token |
| Silent socket | closed after 60 s; Bun pings shortly before |
| Command without any reply data | stream closed after 60 s |
| Requests waiting for a connector that is expected back | 200, for up to 5 s each |

## Threat model

Assets: the customer's Redis data and credentials, the isolation of organizations, and the
availability of the shared container.

| Threat | Answer |
| --- | --- |
| Someone uses Durabull to reach other hosts in the customer's network | `OPEN` has no address; the target is local configuration. An unrestricted Redis user could still run `MIGRATE` or `REPLICAOF`, so only a limited ACL user guarantees it. The documentation says so and gives one |
| Durabull or its database is compromised | The attacker can send Redis commands through live tunnels, limited by the Redis user's ACL. No Redis credential or network address is stored here. Docs recommend a dedicated ACL user |
| Token is stolen | The thief can pose as that one connection's Redis: read the commands sent to it and return false data. No other connection, no API access. Rotation ends their socket at once |
| Token is guessed | 256 random bits, rate limits per address and per token, the same answer for an unknown connection and a wrong secret |
| Database is read | Only hashes of random 256-bit secrets |
| Tenant A reaches tenant B | The session map is keyed by the connection id inside the verified token; callers get that id from an organization-scoped query |
| Malicious connector: garbage frames, unknown ids, credit overruns, floods | Any violation of the protocol closes the socket; frames are bounded and counted; reconnects are rate limited |
| Malicious Redis: huge or endless replies, tiny-element arrays, unsolicited replies | The reply guard counts bytes and elements before ioredis buffers them. It ends that stream and its commands, which are not sent again |
| Rights grow by accident | The connector refuses a `REDIS_URL` with a user name but no password, which would log in as `default`, and one with options it does not read |
| Compromised Durabull floods the customer's Redis with connections | 16 per socket, counted until each is really closed |
| Replies cut into tiny frames | Every frame has a minimum charge, because the parser keeps each as a buffer of its own (about 200 bytes) and searches an unfinished line again every time |
| One organization fills the shared limits, for example with replies that never end | It is the one that loses a stream, not another organization; a reply also has a time limit |
| Slow Redis or connector | Credit per stream, bounded queues, stall timeout |
| Half-open sockets | 60 s idle timeout on the server, 90 s on the connector |
| Man in the middle | `wss://` with certificate checks; plain `ws://` only to loopback unless allowed explicitly |
| Log injection and leaks | The connector sends numeric reasons, no text. Neither side logs tokens, URLs or data |
| Cross-site WebSocket use | Needs the `Authorization` header, which browsers cannot set; cookies are ignored |

Accepted: a hostile customer can feed their own dashboard false data, which is equally true of a
direct connection. Per-address limits rely on the proxy's client address header, as everywhere else.

## Cost

Measured with `apps/api/src/connector/benchmark.ts` in Linux with one CPU:

| What | Result |
| --- | --- |
| Memory of an idle connector on the server | 10 KiB with 100 connectors, 10 KiB with 500 |
| 500 idle connectors | 0.18 % of one CPU |
| Latency added to a command | 0.08 ms median, without the network |
| Bytes added | 7 per command and 11 per reply; 0.07 % for large values |
| Traffic of an idle connector | 2 bytes out and 6 in per minute, plus TLS and TCP |
| Database, only while there are connectors | one small query every 5 s, two per minute more |

Memory that ioredis needs per array element, measured with 200,000 elements in Bun 1.5: up to 124 bytes at
the peak for empty and short strings, integers, nulls and nested arrays, and about 570 for an error. Large
strings take two to three times their bytes, because the raw and the decoded form exist together. RESP3
types are refused by their first byte.

A reply of 30 MB sent one byte per frame, by 10 and by 20 connectors at once: the charge stays at 64 MiB and
the process grew by 87 to 182 MB at the peak, which includes buffers of ended streams that were not collected
yet (at most 54 MB after a collection). Without the minimum charge it grew by 227 MB in 16 seconds with 10
connectors, charged as 1 MiB, so nothing limited it. The same with a status line blocked the event loop for 6.9 s, now 11 ms.
Fragments of an unfinished WebSocket message are joined by Bun and limited to one frame.

## Consequences

- Tokens and instances get two new tables; `redis_connection` itself is unchanged. Code that needs a
  real URL must ask `isConnectorRedisUrl()`.
- The documentation and the public catalog leave the connector out until it is launched. The steps, in
  order, are in `docs/launch/private-redis-connector/README.md`.
- Turning the switch off, or going back to an older release, leaves such connections unreachable, not
  broken: rows, rules and tokens stay.
