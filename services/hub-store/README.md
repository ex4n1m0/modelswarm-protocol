# hub-store

The **chat mailbox** of Deeparzak's account server, on the owner's own
machine. The account server (`apps/tracker`) keeps what its hub routes need
— each peer's addresses, each room's host, each peer's inbox of sealed
envelopes, who is online — in a store it reaches over HTTPS. Until
2026-12-27 that store was a Redis hosted by Upstash, on a free allowance of
500,000 commands a month that ran out on the 27th, which took the Only
Humans Chat down with it. This service holds the same data in a **Redis
that listens on this machine only**, behind the VM's existing Caddy, and
answers **the same HTTP protocol** the account server already spoke — so the
account server's code did not change, only its two variables did.

Like `deeparzak-relay` next to it, this is one self-contained Node service:
**no packages, no build step** — only Node's built-in modules, plain
CommonJS, for the Node 20 on the VM.

## What it is

- **A gate in front of a Redis.** The Redis is not reachable from outside
  the machine. This service is the only way in, over HTTPS, with a bearer
  token.
- **Twelve commands, one namespace.** Of everything Redis can do, only the
  commands the hub routes use pass — `get`, `set`, `del`, `expire`,
  `rpush`, `lrange`, `ltrim`, `lpop`, `lmpop`, `zadd`, `zrem`,
  `zremrangebyscore`, `zcard` — and only on keys that start with `dm1:`,
  the hub's namespace (ADR-013 D4). A stolen token reaches this mailbox and
  nothing else: no other key, no configuration, no script, no flush.
- **Opaque.** The values are the peers' signed records and sealed
  envelopes. The service stores and returns them as it is told and never
  looks inside — as Upstash did not.
- **On disk.** The Redis keeps an append-only file (`appendfsync everysec`),
  so a restart loses at most a second of mail. Everything in it is
  short-lived by design (records 300 s, presence 300 s, a day's inbox), so
  there is nothing to back up.
- **Fails fast.** While its Redis is away the service answers **503** at
  once and reconnects on its own; it never holds a request waiting.
- **Cheap to refuse.** Nothing a stranger sends before a token is checked
  costs much: Node's own 16 KiB limit on a request's head stays, and a body
  is read only after the token. (For the same reason the account server
  sends this service its long commands as a body, not as a URL.)

## Running

```
node server.js
```

Configuration comes from the environment:

| variable | meaning |
|---|---|
| `HUB_STORE_TOKEN` | *required.* The bearer token, at least 32 characters. Make it with `openssl rand -hex 32`. The account server carries the same value. |
| `HUB_STORE_LISTEN` | `127.0.0.1:38117` by default (`[::1]:38117` for IPv6). Must be a loopback address: TLS is Caddy's work. |
| `REDIS_URL` | *required.* `redis://:<password>@127.0.0.1:6379`. Must name this machine; the process refuses any other. |

The process exits with a plain message when one of these is missing or
unsafe.

## HTTP API

Every request but `/healthz` needs `Authorization: Bearer <token>`; without
it the answer is `401 {"error":"Unauthorized"}`.

| request | answer |
|---|---|
| `GET /healthz` | `200 {"ok":true}` while the connection to the Redis is up, else `503 {"ok":false}`. No token needed, and it asks nothing of the Redis: it says whether the connection is up, so a stranger cannot put commands ahead of the account server's by asking it. |
| `POST /<command>` | One command, its arguments a JSON array of strings in the body: `["dm1:peer:…", "{…}", "EX", "300"]`. `200 {"result": …}`. **This is the form the account server uses with this service** — a registration's address list makes a long URL, and a body is read only after the token is checked. |
| `GET\|POST /<command>/<arg>/<arg>...?ARG=value&FLAG` | One command in the URL instead: the path segments are its arguments, then the query parameters (`?EX=300` is the two arguments `EX` and `300`; a bare `&NX` is one). Upstash's own form, which the account server keeps for its Upstash fallback. A request head longer than Node's 16 KiB is not taken. |
| `POST /pipeline` | Body: an array of commands, each an array of strings. They run in order; the answer is an array in the same order, `{"result": …}` per command, or `{"error": "…"}` for the one that failed — the rest still run. |

A request that breaks the rules — a command not listed above, a key outside
`dm1:`, the wrong number of arguments, a malformed body — is refused with
`400 {"error":"…"}` (inside a pipeline: an `{"error"}` of its own). A body
over 4 MiB is `413`. When the Redis is away the answer is `503`.

Replies are plain JSON: `"OK"`, a number, a string, `null`, or an array of
them — the shapes `lib/hub-store.ts` of the account server reads.

**About `lmpop`.** A drain must not lose mail: read the box, then clear it,
is two commands, and a message pushed between them is deleted without being
delivered. So with this service the account server's drain is ONE command —
`LMPOP 1 <key> [LEFT] [COUNT n]` — which Redis 7 has and Ubuntu 22.04's
Redis 6 does not. The service makes it from two commands of its own run as
one transaction, and shapes the reply as LMPOP would: `[key, items]`, or
`null` on an empty list. (For its Upstash fallback the account server keeps
the two commands it always used.)

**About a refused command.** Inside a pipeline the service answers `200`
with an `{"error": …}` element for a command Redis refused — for want of
memory, with `maxmemory` and `noeviction` set. The account server treats
that as a failure of the whole pipeline: the sender is told, and the mail
stays with it to be sent again.

## Tests

```
node --test          # against the fake Redis in testing/fake-redis.js
```

Thirty-six tests over real sockets on 127.0.0.1: the protocol command by
command, every refusal, the failure behaviour (a Redis that goes away, that
never answers, that talks nonsense), and that neither the token nor a key
nor a value ever reaches the log. `npm test` is the same command.

On the machine it runs on, the same file runs against the real Redis:

```
HUB_STORE_TEST_REDIS_URL='redis://:<password>@127.0.0.1:6379/15' node --test
```

and leaves its keys under `dm1:t:*` in database 15 of that Redis.

A second check lives with the account server — `apps/tracker`, file
`tests/hub-store-wire.test.ts`: its real store class against this real
service, answer for answer as the in-memory store. Given
`HUB_STORE_LIVE_URL` and `HUB_STORE_LIVE_TOKEN`, it runs once more against
the deployed service and removes what it wrote.

## Deployment (the VM `msp-relay`, 2026-12-27)

Recorded here because the next move of this service will need it.

```
apt-get install -y redis-server                  # Redis 6, 127.0.0.1 by default
# /etc/redis/redis.conf, at the end: requirepass, appendonly yes,
#   appendfsync everysec, maxmemory 96mb, maxmemory-policy noeviction
useradd --system --no-create-home --shell /usr/sbin/nologin hubstore
mkdir -p /opt/hub-store /etc/hub-store           # server.js + README.md; env (root:hubstore 0640)
cp hub-store.service /etc/systemd/system/ && systemctl enable --now hub-store
```

Caddy, one more site in `/etc/caddy/Caddyfile` (the certificate is Caddy's
to obtain, once the name resolves to this machine):

```
hub.deepflux.space {
    reverse_proxy 127.0.0.1:38117 {
        transport http {
            keepalive 10s
        }
    }
}
```

**The `keepalive 10s` matters.** Caddy keeps an idle connection to the
service for two minutes by default; the service ends its own idle
connections after 30 s. Whichever ends a connection first while the other is
about to reuse it turns the next request into a 502 — and a request with a
body is not retried. With Caddy at 10 s, the proxy always closes first.
(`keepalive` is the name Caddy 2.11 takes; it is the upstream idle-connection
timeout.)

No firewall rule: 80 and 443 were open (`staging-web-tls`) and Redis is not
reachable from outside.

The account server then carries two more variables, in place of the Upstash
pair, which stays as the fallback:

| variable | value |
|---|---|
| `DM1_HUB_STORE_URL` | `https://hub.deepflux.space` |
| `DM1_HUB_STORE_TOKEN` | the token from `/etc/hub-store/env` |

**Back to Upstash:** promote the account server's previous deployment, or
remove those two variables and deploy again — `lib/hub-store.ts` falls back
to `DM1_UPSTASH_REDIS_REST_URL` / `_TOKEN` by itself. Nothing in Redis needs
moving: it holds minutes of records and at most a day of undelivered mail.
