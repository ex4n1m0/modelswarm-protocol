# deeparzak-relay

An authenticated **byte relay** for Deeparzak: it lets two desktop
installations of the **same account** — each behind its own home router —
reach each other without any inbound port forwarding. Both apps connect
*out* to this service over HTTPS, authenticate with a 144-byte admission
ticket signed by the account server, and then exchange opaque frames. The
relay pairs the two installations and copies bytes; it can never read them,
because the apps encrypt everything end to end.

This is a single self-contained Node service: **no packages, no build
step** — only Node built-in modules (`node:http`, `node:crypto`), plain
CommonJS, targeting the Node 20 standard library. One seat (one
installation, keyed by its Ed25519 public key) holds exactly one held-open
download stream; frames flow to it as they arrive, and never more than
about a megabyte waits in the relay for it (see "Flow control").

## Running

```
node relay.js
```

`node relay.js` reads configuration from the environment and listens. The
server factory is exported for tests:

```
node --test        # runs relay.test.js over real TCP sockets on 127.0.0.1
```

`createRelay({ publicKeys, maxSessions, maxPairsPerSession, now, stallMs,
pendingMs, log })` returns
`{ server, close(), counters }`; `server` is an unlistened `http.Server`,
`close()` is an idempotent promise that sends `Close {reason 2}` to every
live pair, ends all streams and stops listening. Pass `log: null` to
silence logging. `stallMs` (default 30 s) is how long a computer may take
none of what waits for it before its pair is closed (see "Flow control");
`pendingMs` (default 60 s) how long a pair may stay pending, or open with
nothing carried, before it is swept; `maxPairsPerSession` (default 64) the
per-session connection limit.

## Environment variables

| variable | default | meaning |
|---|---|---|
| `PORT` | `38116` | TCP port to listen on (integer, 1–65535). |
| `HOST` | `127.0.0.1` | Bind address. Bind a loopback/LAN address and let the reverse proxy terminate TLS; do not expose this process directly to the internet. |
| `RELAY_TICKET_PUBLIC_KEYS` | *required* | Comma-separated account-server signing keys: `<keyId>:<base64>` where base64 decodes to the raw 32-byte Ed25519 **public** key, e.g. `1:MCowBQ==` (several key ids allowed, matching the ticket's `keyId` byte). The process exits with a clear message when this is absent or malformed. |
| `MAX_SESSIONS` | `1000` | Session-table capacity; hello returns **503** when full (replacing an existing seat is still allowed). |

## HTTP API

| route | meaning |
|---|---|
| `POST /v1/hello` | Header `x-deeparzak-ticket`: standard base64 (with padding) of the 144-byte ticket; body must be empty (413 beyond 64 KiB, 400 for non-empty or malformed). Valid ticket → `200 {"session":"<64 hex chars>"}` (32 random bytes — a bearer secret). Errors: `400` malformed header, `401 {"error":"ticket"}` invalid/expired, `429` more than 30 hellos/minute from one address, `503` table full. Behind the reverse proxy every connection is the proxy's, so the address counted is the one the proxy saw — the last `X-Forwarded-For` entry, believed only when the connection comes from this machine. One seat per public key: a new hello replaces the old seat and closes its streams. A seat that never opens a download stream is dropped after 60 s. |
| `GET /v1/dl` | Header `x-deeparzak-session`. `401` unknown session; otherwise `200`, `application/octet-stream`, `Cache-Control: no-store`, `nosniff`, chunked, held open. Every frame for the session is written and flushed at once. A second dl stream replaces the first. The seat is **online** exactly while its dl stream is open; when it ends for any reason the session is removed and peers get `Close {reason 1}`. |
| `POST /v1/send` | Header `x-deeparzak-session`; body is a batch of frames; `Content-Length` required, at most 4 MiB (413 beyond, 400 if missing). The whole body is read first, then its frames are handled in order; at most four bodies of one session are held at once — a place is taken before the reading and given back only when that body's frames are done being carried (a fifth answers `429 {"error":"busy"}`), so a sender whose receiver trickles cannot park bodies without end. Bodies for one session are handled strictly one at a time in the order the requests started, so an overlapping client cannot scramble frame order. Protocol violations (unknown type, length beyond the body, Data payload > 60000, malformed payload sizes) answer **400** and end the session (dl closed, peers told). |

## Wire formats (little-endian)

Ticket (144 bytes): magic `"DZT1"` · keyId u8 · flags u8 (0) · reserved u16 (0) ·
account = first 16 bytes of SHA-256(account id) · Ed25519 public key (raw 32) ·
expiresUnixMs u64 · nonce 16 · Ed25519 signature over bytes [0..80).

Frame: type u8 · conn u32 (0 = not about a connection) · payload length u16 ·
payload. Types: `1 Ping`, `2 Pong`, `3 Call`, `4 Offer`, `5 Accept`,
`6 Refuse`, `7 Connected`, `8 Data`, `9 Close`, `10 NoRoute`, `11 Bye` (the
computer is done with its session — signed out: it ends at once and its
peers get `Close {reason 1}`) — see the relay spec for the exact semantics
and reason codes. Limits: ≤ 64 open+pending connections per session
(NoRoute reason 4 beyond — each computer of an account has at most two with
another), ≤ 60 000 bytes per Data payload, ≤ 60 Calls in 10 seconds per
session (NoRoute reason 4 beyond, so a caller waits), at most one Pong
every 500 ms per session and none into a backed-up stream, a pair pending
for 60 s or open with nothing carried for 60 s is closed (reason 0, both
sides told).

## Flow control

Toward one computer at most 1 MiB waits in the relay — bytes written but
not yet taken by the sockets. A Data frame that would go beyond that waits
until the computer's stream drains; the sender's request is answered only
then, so the sender is slowed to the receiver. Nothing is ever dropped for
a computer that keeps taking its bytes, however slowly: a pair is closed
with `Close {reason 3}` only when more than that much waits and the
sockets have taken nothing for `stallMs` (30 s) — a computer that stopped.

(Measured on Node 26, and the reason it is done this way: `write()` on a
healthy stream answers `false` to every 60 KB frame — a socket's watermark
is 16 KiB — and `drain` comes once the whole burst is flushed. So neither
the return value nor the time since the last `drain` says how much is
really waiting; `writableLength` does, and it goes down as frames are
taken.)

## Logging discipline

The relay logs **only event names, reasons and counts** — never tickets,
session ids, install ids or frame bytes. Configure your log collector
accordingly; the JSON lines look like
`{"t":"...","event":"hello_reject","reason":"signature"}`.

## Deployment — deliberately NOT done here

This service ships as code only. The following production deployment steps
are **still to do** on the owner's server:

1. **systemd unit** (not installed) — sketch:

   ```ini
   # /etc/systemd/system/deeparzak-relay.service
   [Unit]
   Description=Deeparzak byte relay
   After=network-online.target

   [Service]
   ExecStart=/usr/bin/node /opt/deeparzak-relay/relay.js
   Environment=PORT=38116
   Environment=HOST=127.0.0.1
   Environment=RELAY_TICKET_PUBLIC_KEYS=<keyId>:<base64 public key>
   Environment=MAX_SESSIONS=1000
   Restart=always
   User=deeparzak
   NoNewPrivileges=true
   ProtectSystem=strict

   [Install]
   WantedBy=multi-user.target
   ```

2. **Caddy site block** (not configured) — the relay must sit behind the
   existing Caddy reverse proxy for TLS, with **`flush_interval -1`** so
   the held-open download streams are not buffered:

   ```
   relay.deepflux.space {
       reverse_proxy 127.0.0.1:38116 {
           flush_interval -1
       }
   }
   ```

   Without `flush_interval -1`, Caddy would buffer the chunked download
   stream and frames would not reach apps in real time. Caddy connects from
   this machine and names the real caller in `X-Forwarded-For` (it does so
   by default) — that is what the hello rate limit counts.

3. **`RELAY_URL` handout** — the account server (tracker) is expected to
   hand out `RELAY_URL` pointing at this public HTTPS endpoint so apps
   know where to connect; that wiring lives in the account-server route,
   not here.

## Documented edge decisions

Where the spec leaves room, this implementation picks one deterministic
behavior:

- A header that is not standard base64 (or missing) → `400`; base64 that
  decodes to anything but 144 bytes → `401 {"error":"ticket"}` (the ticket
  itself is invalid).
- A `Call` reusing a conn id already present in the caller's session is
  ignored and counted (not an enumerated violation); honoring it would
  corrupt routing.
- An `Accept` whose embedded target ticket fails re-validation closes the
  pair with `Close {reason 0}` on both sides and is counted. (It used to be
  ignored with the pair kept pending; nothing ever came to retry, and a
  pending pair counts toward the limit for good — a computer whose ticket
  ran out during an outage was left with sixty-four of them.)
- A pair still pending 60 s after its `Call` — or open 60 s with no `Data`
  carried, a handshake that never happened — is swept: `Close {reason 0}`
  on both sides. Swept every 5 s (more often where `pendingMs` is
  shortened for the tests).
- A seat whose download stream has a queueful (`QUEUE_SOFT` or more)
  waiting while nothing of it has left for `stallMs` is swept too, its
  session removed: a computer that stopped reading, whatever the frames —
  a pair's own stall rule sees only Data, and a poller's little NoRoutes
  would otherwise wait in such a stream for good.
- A `Ping` is answered with at most one `Pong` per 500 ms per session, and
  none while that session's download stream has `QUEUE_SOFT` or more
  waiting: a computer not reading it is not waiting for one. Answered one
  for one, a session posting nothing but 7-byte Pings and reading nothing
  grew the relay's memory without end.
- `Call`s are limited to 60 per 10 s per session; beyond that the caller
  gets `NoRoute {reason 4}` ("full", which an app waits out). Routine
  routing (`call_routed`, `no_route`) is counted, not logged: a job waiting
  for an offline computer polls twice a second.
- `Bye` (type 11, empty payload) ends the session at once with the same
  peer notification as a lost download stream (`Close {reason 1}`); the
  POST carrying it is still answered `200`. A `Bye` with a payload is a
  violation.
- `Data` on a pair that is still pending (before `Accept`) is ignored —
  bytes must not flow before the target accepted.
- Payload-size mismatches on structured frames (Ping/Pong 0, Call 176,
  Accept 144, Refuse 1, Close 1, Bye 0) end the session, same as the
  enumerated violations; a trailing partial frame in a body does too.
- Frames are forwarded in order; a violating frame ends the session after
  the frames before it in the same body were processed.
- On graceful shutdown (`close()`, SIGINT/SIGTERM) every live pair gets
  `Close {reason 2}` on both sides before the streams are ended.
