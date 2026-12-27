# ADR-0003: Private Redis connector

Status: Accepted · 2026-12-26 · Off by default. `DURABULL_CONNECTOR_ENABLED` is `true`, `false` or a list of
organization ids, for which the server alone decides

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
| Sockets per instance | 400 |
| Streams per instance | 96, see "Why 96 streams and 400 sockets" |
| When either is full | an organization with the most gives way, if it still has more than the newcomer's afterwards. Two of each are safe from that. Then streams go that are idle for 0.5 s, or whose command is not answered completely after 5 s, however much of the answer arrived. Otherwise the newcomer is refused |
| Sockets per connection | 4; the oldest is replaced |
| Streams per socket | 8. The connector allows 16 Redis connections, including ones being opened or closed |
| Frame | 32 KiB payload |
| Commands | 4 MiB per stream, 4 MiB waiting per socket, 8 MiB per process for both together. They count until they are both sent and answered. One that waits to be sent counts at least 512 bytes |
| One Redis reply | 16 MiB, counting 128 bytes of overhead per element, 1 KiB per error and at least 512 bytes per frame |
| Replies in progress or unread | 20 MiB per stream, 24 MiB per process. Counts what is allocated, and what waits in the windows |
| Replies without a turn | Every stream may always hold 256 KiB. Beyond that 768 KiB per organization and 4 MiB for all together, so one reply of 1 MiB |
| Larger replies | one at a time in the process, see "Why large replies take turns" |
| Rate while others wait for that reply | 2 Mbit/s, and at most 3 s behind |
| Waiting for a turn | 80 s, then the page says so. Cloudflare ends a request after 100 s |
| Collecting garbage | after every 16 MiB that was passed on or thrown away, but at most every 2 s |
| Replies passed on to ioredis | 32 MiB of cost per second for the process, burst 16 MiB. When that is used up, organizations are served one after another. The rest waits in its window, which counts as held |
| Over a limit per process | the organization that uses the most loses its largest stream or socket. For replies, organizations that wasted a turn in the last 80 s go first, and the reply that has its turn is safe |
| After a stream ended for a limit | its organization gets no new stream for 5 s |
| Time for all replies to commands sent together | 5 minutes: 16 MiB need 0.45 Mbit/s, 1 MiB 28 kbit/s |
| Frames, pings and pongs | 1,000 per second, burst 5,000, for all sockets of an organization. A frame of 1 KiB or more, or one that completes an answer, counts an eighth |
| Connector: answers to pings | none while its socket is congested; closed above 4 MiB of unsent data |
| Connect attempts | burst 30 then one every 2 s per IPv4 address or IPv6 /64; burst 10 then one every 5 s per token |
| Silent socket | closed after 60 s; Bun pings shortly before |
| Connector: no welcome after the handshake | closed after 15 s, then tried again |
| Command without any reply data | stream closed after 60 s |
| Requests waiting for a connector that is expected back | 200, of them 20 per connection, for up to 5 s each |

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
| Replies cut into tiny frames | Every frame has a minimum charge and counts towards a limit per organization. The parser only sees whole lines and strings, see below |
| One organization fills the shared limits, for example with replies that never end | It is the one that loses a stream, not another organization, and it waits before the next. A reply also has a time limit |
| A few organizations hold replies that never end, so that honest large pages do not fit | They lose the turn after 3 s without data and are last in the line for 80 s. Pages up to 1 MiB need no turn, and those up to 256 KiB never wait for others |
| One sends a large reply at just over 2 Mbit/s | It can keep the turn for up to 100 s, and a large page that waits for 80 s fails with a message. The next turn is somebody else's |
| Many organizations send large replies that never end | Each delays large pages by about 3 s. With 20 of them a page of 10 MB waited up to 65 s, with 28 up to 84 s. From about 25 on, large pages of everybody can fail. Small ones still load. Only organizations on the list can do it during the trial |
| Many organizations with one connector each fill all places | An organization that `DURABULL_CONNECTOR_ENABLED` does not name takes none. Without a list, the 401st is refused until one leaves. It says so, and tries again after a minute |
| Many organizations hold streams whose replies never end, silent or with a byte now and then | When others need the place, one gives way 5 s after its command, whatever arrived since. Its organization is last in the line for 80 s, unless the data waited for this side. 64 organizations that send a byte every 4 s on 2 streams each keep the others out for those 5 s, before it was for good |
| A connector answers a large command before it took all of it | The rest is still in memory here, so it counts until it is sent or the stream ends |
| The end of one reply and the beginning of a large one arrive in one piece | The cost is noted where each reply ends, so the new one counts in full |
| Many organizations add large jobs, and their connectors do not take or answer them | The commands count until they are answered. The requests themselves, up to 1 MiB each, take memory before they reach a connector. That is the same for direct connections |
| A connector announces 16 MB and sends one byte, on many streams | A buffer grows with what arrives, and all of it counts |
| Compromised Durabull floods the connector with pings | It answers none while congested and closes a socket that does not take its data |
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

### Why ioredis never sees half a string

redis-parser joins a string that arrives in pieces in one pool for the whole process, three times the size
of the string, and every piece cut from that pool keeps all of it in memory. Tiny strings that were cut in
two pinned hundreds of megabytes this way and killed the server. The tunnel therefore joins split strings
and lines itself and hands on only whole ones, so the pool is never used for a connector. The buffer grows with what
arrives, four times at most and not past the next limit, because the size is only what the sender says. With a
buffer of the announced size, 96 stalled replies of 16 MB counted as 1.5 GB of live memory for the engine. It
then collected garbage so late that normal traffic took 170 to 370 MB more. Now it takes 20 to 50 MB,
against about 20 without the stalled replies. This needs no patch of a dependency. Direct connections still go through the parser as
before, with that weakness: there it takes a hostile Redis that a customer connected by address.

### Why replies are paced

A finished reply is garbage and no longer counts as held, but its memory is only free after a collection,
and half a CPU does not collect as fast as a fast connector sends. Without a rate, connectors that completed
one 16 MB reply after another killed the server although every limit held. The rate counts cost, not bytes on
the wire: 256 KiB of window can carry 60 MiB worth of tiny errors. When it is used up, waiting organizations are
served in turn, so a small page does not wait behind everything a flood has sent.

The price: one 15 MB value takes about 0.45 s instead of 0.09 s when many follow each other. Values of 1 MB
and pages of 2 MB run at 32 MB per second after the first 16 MB. Small replies are as fast as before.

### Why large replies take turns

One page may hold 20 MiB and the process 24 MiB, so two large pages at once do not fit. The first version
ended one of them when the limit was reached: first the largest, later the one that had been arriving for
longest. That was the honest customer with a slow uplink. A page of 14 MB at 3 Mbit/s takes 37 s and never
finished while four others held unfinished replies, and three honest customers with such pages cut each other.

Now nothing is ended for being large. Above 1 MiB a reply needs a turn, and there is one turn at a time. The
others stay in their windows, which hold at most 256 KiB each and stop the connector from sending more. The
next turn goes to the organization that had one longest ago, so many streams give nobody more turns.
Whoever has the turn has to keep going, but only while somebody else has waited for 3 s.

This replaced two rules: "the oldest large reply goes first" and "a share of the rate for each organization".
The share could go far into debt after one large page and then made its small pages wait during a flood.

**What a waiting page does not hold up.** At first an organization could hold 1 MiB in all without a turn. A
large page that waited used that up, so a page of 20 KB on another connection of the same organization waited
too, up to 36 s, or 33 s because of a turn of somebody else. And 17 organizations with 250 KB
that never ended filled the room for all, below the size from which a slow reply is cut. Now every stream may
hold 256 KiB, like its window, and only the part beyond that counts. All that can fill the shared room is
therefore also large enough to be cut.

This relaxes a bound, but 96 streams with 256 KiB are 24 MiB, the limit for the process. Replies, buffers and
windows together stay at 24 MiB, and above that the organization that uses
the most loses a stream. While a buffer grows, the old and the new one exist for a moment before that check, so
the most there can be is 24 MiB plus one reply of 16 MiB. The old buffer counts towards the rate, as garbage.

**Alert checks have a client of their own** for connections through a connector. Replies on one client arrive in
order, so a page that waited for its turn also held up the checks behind it until they timed out after 30 s. The
cost is one more stream per connection with queue rules, which gives way while it is idle. Direct connections still share one client.

Replies now add up only for commands written in the same turn of the event loop, which is how a pipeline and
the jobs of one page are sent. Before, two people who opened large pages of one connection at the same time
reached the limit of one page together. ioredis reads one reply after another, so the second still waits for
the first, and so do smaller pages of that connection.

The success of an honest customer over 60 s, with simulated uplinks and the real session code. "Before" is the
version that ended large replies:

| Scenario | Before | Now |
| --- | --- | --- |
| 14 MB at 3 Mbit/s while four organizations hold unfinished 9 MB | 0 of 2 | 1 of 1, 46 s including the wait |
| 10 MB at 20 Mbit/s while ten hold 2.5 MB | 8 of 11 | 4 of 4, median 6.9 s, longest 33 s |
| Three honest customers, 14 MB at 10 Mbit/s each | 8 of 13 | 5 of 5, longest 32 s |
| Two people on one connection, 13 MB each | 7 of 21 | 28 of 28 |
| 200 KB pages while ten hold 2.5 MB | 243 of 243 | 245 of 245, median 0.04 s |
| 10 MB while a hundred hold 2.5 MB | 0 of 9 | 0 of 7 |
| 200 KB while a hundred hold 2.5 MB | 122 of 122, longest 2.5 s | 215 of 215, longest 0.9 s |
| 200 KB while a hundred send one byte per frame, over real sockets, 25 s | 84 of 84, longest 2.8 s | 223 of 223, longest 0.02 s |

And what the first version of the turns got wrong:

| Scenario | First version | Now |
| --- | --- | --- |
| 20 KB while a large page of the same organization waits | 9 loaded, longest 36 s | 186 loaded, longest 0.01 s |
| The same behind the turn of another organization | 23 loaded, longest 33 s | 186 loaded, longest 0.01 s |
| 300 KB while 17 organizations hold 250 KB that never end | 3 loaded, longest 53 s | 154 loaded, longest 0.13 s |
| 20 KB while 20 organizations hold 2.5 MB on 4 streams each and an own large page waits, 100 s | longest 61 s | longest 0.01 s |

### Why 96 streams and 400 sockets

At first 1,000 sockets with 8 streams each were allowed. With 3,200 stalled streams the server took more memory than
it has. What one of each costs, with the peers in another process:

| What | Memory |
| --- | --- |
| Socket without streams | too little to measure among 1,000; 10 KiB in Linux |
| Stream | 2.6 KB |
| The same with its ioredis client | 8 KB, 18 KB resident |
| BullMQ queue on it, which a direct connection needs as well | about 50 KB |

So 3,200 idle streams are about 50 MB. The rest was garbage: every new stream may send 256 KB at once, most were
ended because all together were over the limit, then 32 MiB, and the next one began. The engine collects when there is about as much
garbage as live data, and the live data of the whole application is large. Earlier measurements used a small
process, or one filled with inert memory, and so showed too little. These are with the whole application loaded,
20 honest customers next to the attack, 14 s, on a Mac without a memory limit, with the engine told that it has
512 MB:

| Highest memory above the start | Without these limits | Now |
| --- | --- | --- |
| 380 organizations, 8 streams each, stalled at 250 KB, three runs | 352 to 445 MB | 50 to 78 MB |
| Values of 1 MB, one after another, 40 connectors with 4 streams | 202 MB | 89 MB |
| Values of 16 MB, one after another, 10 connectors | 183 MB | 105 MB |
| 60 organizations, 8 streams each, stalled at 2.5 MB | 150 MB | 74 MB |
| Replies of tiny errors that end | 114 MB | 3 MB |
| Replies of tiny errors that never end | 75 MB | 2 MB |
| The others: integers, one byte per frame, 16 MB announced, no attack | 1 to 18 MB | 0 to 14 MB |
| 64 organizations add jobs of 0.9 MB again and again, and their connectors do not take them | not measured | 121 MB |
| The same when they take them and never answer | not measured | 93 MB |
| The same requests without any Redis | | 61 MB |
| Jobs that are not taken, together with the first row, seven runs | not measured | 92 to 172 MB |
| 64 organizations answer such jobs after the first part and take no more | 235 MB | 64 MB |
| 380 organizations, 8 streams each, whose large reply begins in the piece in which another one ends | 93 MB | 8 MB |

In the last two rows "without" means without counting these two cases.

- **96 streams**, because 96 windows of 256 KiB are the 24 MiB that all replies may hold. So nobody is ended for
  using what everybody may: with 128 streams and 24 MiB, 128 honest customers at once lost pages.
- **Commands count until they are sent and answered**, 8 MiB in all. A job of 0.9 MB is there about five times: as the
  request, its text, what was read from it, and twice as a command. The limit counts it once, so 8 MiB are about
  40 MB. At first only commands that were not sent counted, up to 32 MiB.
- **Collecting after 16 MiB, but at most every 2 s**, because everybody waits meanwhile. It takes 14 to 36 ms on
  average on a busy Mac, 89 ms at most, and up to 95 ms on average and 144 ms at most on its slow cores. In one
  run in which that Mac gave the process 5 % of a core it took 936 ms. The review measured up to 441 ms. The time in
  between costs memory: values that follow each other take 90 to 105 MB instead of 20 to 30 MB. A page of 200 KB does
  not cause a collection.
- **400 sockets.** They are cheap, so this is not about memory. The runs above had up to 400 of
  them, and more has only been tested without traffic.
- **The sum.** The compiled application takes 31 MB at rest in its container, and 343 MB in the worst run, see
  "Measured under attack". Earlier versions of this document said 235 to 300 MB at rest and up to 498 MB under attack.
  Those came from the application run from its sources, with a whole PostgreSQL inside the process. Production has
  neither. For the same reason the table above shows what the limits change, and not what production uses.
- **What large writes can block.** About 4 MB of commands without an answer fit on one connection: of five jobs of 900 KB
  added at once, one was refused, with a message that blames the connector. The 8 MiB for the process are full when 8
  or 9 organizations each have one such job without an answer. Then large writes of others are ended as well.
- **A full server and slow pages.** While all 96 places stay taken, a page that needs more than 5 s can lose its place
  every time. In a simulation of the review with more than 100 quick customers, such a page did not load once in 10 minutes.
- **Announced arrays slow everybody.** The rate of 32 MiB per second counts an array when it is announced, so 10 bytes
  can use half a second of it. With 5 organizations that send such replies on 4 streams each, 20 customers still loaded
  all their pages, the longest in 4 s. With 20 of them each page of 200 KB took about 10 s or more, and with 48 or more
  that also take all places, hardly any page loaded. Nobody is blamed for it, because the data waits for this side.
- **What the connector cannot limit.** The API reads a request of up to 1 MiB before anybody knows which Redis it is for.
  64 of them in the same instant took up to 325 MB without any Redis, so with direct connections too. Only the limit on
  requests per client address applies there.

What honest customers notice, with the same setup:

| Load | Result |
| --- | --- |
| 390 customers, each a page of 200 KB every 5 s, 20 s | 1,401 of 1,401, longest 0.03 s |
| 96 customers, each one page after another, 20 s | 2,031 of 2,031, median 0.7 s, longest 2.0 s |
| 200 customers in the same millisecond | 96 at once, 104 are refused and load 5 s later |
| 20 customers while 380 organizations stall 8 streams each, 36 s, two runs | 293 and 319 loaded, 175 and 50 attempts refused |
| 20 customers while 64 organizations send a byte every 4 s on 2 streams each, 36 s | 283 loaded, none in the first 5 s. Before: none at all |

How many customers fit, and when a bigger server is needed, is in
`docs/launch/private-redis-connector/README.md`.

### Measured under attack

The application as it is released: compiled ahead of time, with PostgreSQL in another container, and with 0.5 CPU and
512 MB. The harness is compiled with it, because it asks for the pages itself. The released executable rests at the
same 31 MB. What counts is memory that the system cannot take back (`anon`, `shmem` and `kernel` in `memory.stat`),
read every 20 ms. 60 patterns, three to five runs each, 274 runs of 20 to 90 seconds.

**None of these runs was killed or reached the limit of the container.** Collecting garbage took 82 ms at most, and
the event loop was late by 120 ms at most.

| Pattern | Highest memory in all, lowest and highest run |
| --- | --- |
| At rest | 30 to 35 MB |
| 20 customers, no attack | 40 to 42 MB |
| 390 customers, each a page of 200 KB every 5 s | 71 to 72 MB |
| 96 customers, one page after another | 130 to 138 MB |
| 3,040 stalled streams and 64 organizations with jobs that are not taken, 90 s | 232 to 304 MB |
| The same, 20 s | 207 to 251 MB |
| Jobs of 0.9 MB that are not taken | 169 to 228 MB |
| Such jobs that are taken and never answered | 148 to 184 MB |
| 3,040 streams stalled at 250 KB, 20 and 90 s | 127 to 165 MB |
| Values of 1 to 16 MB, one after another | 109 to 151 MB |
| Large jobs answered before they were taken | 114 to 126 MB |
| 16 MB announced on 800 streams, next to pages of 4 MB | 91 to 100 MB |
| Two replies in one piece, the second a large array | 80 to 83 MB |
| One byte per frame | 36 to 87 MB |
| Arrays, errors and nested replies | 39 to 60 MB |

- **Longer runs:** the worst pattern reached 343 MB in 10 minutes, the highest of all, and 298 MB in another run
  of 30 minutes. After 30 minutes, with the attack over and garbage collected, resident memory was back at 88 to
  99 MB, from 84 at the start, so nothing leaks. In the same time 96 busy customers loaded 201,239 pages without
  one failure.
- **What to plan with:** the rest, the worst increase and 15 % on top are about 394 of 512 MB. Memory for queues that
  are open comes on top, about 47 KB each.
- **What it does not show:** a leak over days, and a machine that shares its CPU with others.
- **Honest customers next to 380 attackers** still lose attempts when all places are taken: of 20 customers who loaded a
  page every 2 s, 70 to 173 pages loaded in 20 s, and 19 to 425 attempts were refused. In one of five runs a single
  customer got no page at all in 20 s.

Flooding a connector with pings (5 GB in 15 s) left it at 69 MB. Before, it grew to 1.9 GB in 6 s.

## Consequences

- Tokens and instances get two new tables; `redis_connection` itself is unchanged. Code that needs a
  real URL must ask `isConnectorRedisUrl()`.
- The documentation and the public catalog leave the connector out until it is launched. The steps, in
  order, are in `docs/launch/private-redis-connector/README.md`.
- Turning the switch off, or going back to an older release, leaves such connections unreachable, not
  broken: rows, rules and tokens stay.
