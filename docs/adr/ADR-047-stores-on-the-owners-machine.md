# ADR-047: The hub's two stores live on the owner's own machine — the mailbox in a Redis behind a small service, the account database in a Postgres

Status: **Live** — the mailbox since 2026-12-27 (production
`tracker-5padh7qr1`), the account database with the deployment after it
(the copy is the move's last step; see "The move" below). Ordered by the
owner on 2026-12-27 ("yes try A and B") after both free allowances ran
out. Both halves were reviewed independently before their deployment — for
security and for correctness; what the reviews changed is at the end.

## Context

The account server (`apps/tracker`) keeps two kinds of thing outside its
own process:

- the **hub's store** — each peer's addresses, each room's host, each
  peer's inbox of sealed envelopes, who is online — in a Redis reached over
  HTTPS (ADR-013 D4, `lib/hub-store.ts`). It was Upstash's free plan:
  500,000 commands a month. On 2026-12-27 they were used up, every hub
  request answered `max requests limit exceeded`, and the Only Humans Chat
  was down for every computer not already connected on one network.
- the **account database** — accounts, machines, sessions, the hub's room
  membership — in Postgres (`lib/store.ts`, `migrations/`). It was Neon's
  free plan: 100 compute-hours a month per project, after which "that
  project's compute is suspended until the next billing period". That is
  not a warning that can be watched off: a busy month stops sign-in,
  the machine list and the rooms.

The owner's direction for both costs is the same — the cheapest that
runs, inside free allowances where there is one — and a machine already
paid for: the Google Cloud VM `msp-relay` (us-west1-b), which already
serves the Commander's relay and, since the same day, the OnlyHumans
website's chat database.

## Decision

**Both stores move onto that VM. Nothing else changes about them: the
protocols the account server speaks stay as they are, so the computers
need no update.**

### A. The mailbox: `services/hub-store`

A Redis that listens on the machine only, behind a small Node service
(built-in modules only) behind the VM's Caddy at `hub.deepflux.space`. It
answers the REST protocol the hub routes already spoke to Upstash, with
thirteen commands and only on keys under `dm1:`; a bearer token, checked
before any body is read; `503` at once while its Redis is away. The account
server names its store by the first COMPLETE pair of variables —
`DM1_HUB_STORE_URL`/`_TOKEN` (this one) before `DM1_UPSTASH_REDIS_REST_URL`/
`_TOKEN` (what it was, left in place). With this store, long commands
travel as a POST body, and a drain is one `LMPOP` (made on the VM from a
transaction, for Redis 6), so a message pushed between reading a box and
clearing it is no longer deleted undelivered.

Everything about running it is in `services/hub-store/README.md`.

### B. The account database: Postgres 17 on the VM, `db.deepflux.space`

- One role `deeparzak` (no superuser, no createdb, no createrole;
  `statement_timeout` 15 s, `idle_in_transaction_session_timeout` 30 s) and
  one database it owns. `pg_hba.conf` takes that role over TLS only
  (`hostssl`), from anywhere, with scram-sha-256.
- **TLS against a pinned certificate.** The server presents a self-signed
  certificate (CN `db.deepflux.space`, valid to 2031); the account server
  carries the same certificate (`ACCOUNT_DATABASE_CA_B64`) and checks the
  connection against it AND the name in the address. There is no
  certificate authority whose compromise or renewal could matter; changing
  the certificate is a redeploy with a new `ACCOUNT_DATABASE_CA_B64`.
  `lib/account-database.mjs` makes the pin one nobody can weaken by
  accident: with a certificate pinned, an address that carries a TLS
  parameter of its own (`sslmode`, `sslrootcert`, ...) is refused —
  node-postgres would let it replace the certificate without a word — and
  on the hosting platform a database on another machine with no certificate
  is refused too.
- One place names the database — `lib/account-database.mjs`:
  `ACCOUNT_DATABASE_URL` wins, `DATABASE_URL` is what it was. The server's
  store (`getStore()`), the migration runner and the copy all go through
  it. On the platform, a missing `ACCOUNT_DATABASE_URL` therefore fails the
  build instead of quietly serving the old database; in production with no
  database named at all, the same. The pool: two connections per instance,
  closed after 30 s idle, with a listener on the pool's error event (a
  connection the database drops while idle is logged and dropped, not an
  uncaught exception that takes the instance down).
- **The move is one production build.** `vercel.json`:
  `npm run db:migrate && next build && npm run db:copy-legacy`. With
  `ACCOUNT_COPY_LEGACY=1`, `scripts/copy-account-database.mjs` copies the
  old database (`DATABASE_URL`) into the new one as the build's LAST step:
  out of one read-only snapshot, into one transaction, tables in the order
  their foreign keys need, every value as the text Postgres prints it.
  It reads every table back and compares; any difference fails the build
  and rolls everything back.
- **The copy empties nothing and runs once.** It takes only a database
  that is provably new: no row in `account_database_origin` (migration
  0019), and every table empty but for what the migrations seed. A
  database that holds anything else was written to — by a deployment that
  served from it before its copy — and is refused, left as it is. It
  writes the row as its last act, so it never runs against that database
  again. Elsewhere than a production build on the platform it is skipped.
  The three variables are Production only.
- After the copy has been verified live, `ACCOUNT_COPY_LEGACY` is removed.
  `DATABASE_URL` stays, pointing at Neon: the frozen copy of the data as
  it was, and what a rollback reads.

## Security analysis

- **The mailbox service** is the only way into its Redis, and a stolen
  token reaches that mailbox and nothing else: one namespace, no script, no
  configuration, no flush. Nothing before the token costs more than a
  request head (Node's 16 KiB limit stays; a body is read only after the
  token). It is on the public Internet behind Caddy's TLS; its refusal
  line is rate-limited so a flood cannot fill the journal.
- **The database** is on a public port (5432) as before in kind — Neon's
  was too — but reachable only over TLS with scram-sha-256, for one
  non-superuser role that owns its database's tables and nothing else. The
  password is 48 characters of a random hex string. While the pin holds —
  and `lib/account-database.mjs` refuses to run without it, on the platform
  — nothing between the account server and the database can read or alter
  what passes, and an impersonating server cannot collect the password.
  Failed password attempts are not rate-limited by the database; they need
  not be: each is a full TLS connection and a scram exchange against far
  more entropy than a bot can spend.
- **A leaked database password is the whole of the owner's accounts**: the
  role can read the password hashes and the session tokens, which are kept
  as they are (a property of the store that predates this move), mint
  sessions, and drop the tables. It cannot read other databases of the
  cluster or files of the machine. The nightly dumps hold the same live
  tokens, and are readable by `postgres` and root only.
- **The VM is shared** with the Commander's relay and the OnlyHumans chat
  database. Limits keep one from starving the others: the statement
  timeouts, the Redis `maxmemory`, the service's `MemoryMax` — and, for the
  database, a connection budget. That Postgres takes **30 connections in
  all** (set low to fit the machine's 1 GB), and the chat site is another
  Vercel project with three connections per instance. The `deeparzak` role
  may hold **12** (`ALTER ROLE deeparzak CONNECTION LIMIT 12`). The budget
  is counted in live connections, not instances: the thirteenth is refused
  at once, and the request that asked for it fails — nothing waits. With
  two connections per instance and the traffic the fleet makes today that
  is far off; if it ever shows in the logs, the answer is a
  transaction-pooling PgBouncer in front of the database, not a higher
  number. A restart of Postgres interrupts the account server for seconds;
  the pool drops the dead connections and the next request opens new ones.
- **The copy reads the old database with the role production uses** (it
  must, to read everything) and writes only to the new one, inside one
  transaction, under an exclusive lock on the signature table. It prints
  no credential; a connection error can name a host and a port, never more.
  Its guards fail the build rather than guess: a self-referring table, a
  circle of foreign keys, a partitioned, unlogged, foreign or materialized
  table, a table whose columns differ, a database behind the old one, a
  database that was written to, a database already signed, a non-production
  build.

## Consequences

- Neither free allowance can stop the service again: the hub's store and
  the account database cost the VM that was already paid for.
- **Back to Upstash** for the mailbox: promote the previous deployment, or
  remove the two `DM1_HUB_STORE_*` variables and deploy again.
- **Back to Neon** for the account database: promote the deployment before
  the move. It reads and writes the old database, which the copy does not
  write to. What was written to the new database after the move is not
  there. (The old database is not frozen in the strict sense: a LOCAL or CI
  build with `DATABASE_URL` alone still runs the migrations against it, as
  every build did before the move. On the platform such a build now fails.)
- **The move needs the old database to answer.** The copy reads Neon; if
  Neon is already suspended for the month, the move cannot be made this
  way until it answers again.
- **The window of the move**: between the copy's snapshot and the new
  deployment answering, the old deployment still writes to Neon. A sign-up
  or a sign-in in those seconds is only in Neon. The owner is the only
  user today and was told the moment it would happen; after the move the
  two are compared for rows the old one has and the new one lacks.
- The VM now holds data that matters (accounts, password hashes, session
  tokens). A nightly `pg_dump` of the `deeparzak` database stays on the VM
  for fourteen days (`/opt/deeparzak-db/backup.sh`, 03:17 UTC,
  `/var/backups/deeparzak-db`); a copy off the machine is the owner's next
  decision.
- Each new connection to the database costs about six round trips from the
  functions to us-west1; the pool keeps its connections thirty seconds for
  that reason (three times node-postgres' default), knowing it holds them.
- Neon Free auto-suspends idle computes; a rollback after a quiet hour
  takes its first request through a cold start.

## The hub's traffic is unchanged by this

Moving the stores removes the ceiling, not the traffic: each computer
still asks the hub for addresses, the room record and its mailbox. The
app-side slowing is release 0.22.0's (the computers' half of the browser
client); the Vercel function-request ceiling it lands on instead is
recorded with that release.

## The reviews (independent, 2026-12-27) — what they changed here

Both reviewers read the working tree without running anything; everything
below was then run and is pinned by a test.

- **The pin could be weakened.** node-postgres lets TLS parameters in the
  address replace a certificate given beside it, so `sslmode=no-verify`
  would have dropped the check silently; and nothing refused an unpinned
  remote database. Now both are refused (`lib/account-database.mjs`,
  `tests/account-database.test.ts` — which shows the library's behaviour
  as the reason).
- **The copy emptied tables.** It began with `TRUNCATE` on the strength of
  "no signature means nothing was written". A deployment that had served
  from the new database before its copy would have had its rows wiped. It
  now takes only a database whose tables are empty but for the migrations'
  own rows, and refuses one that was written to.
- **A preview build could run the copy.** It is skipped outside a
  production build now.
- **The pool had no error listener**: a connection dropped by a restart
  was an uncaught exception. It is logged and dropped now; keep-alive is on.
- **A missing `ACCOUNT_DATABASE_URL` fell back to the old database** (or,
  with nothing named, to the in-memory store) without a word. On the
  platform both now fail the build.
- Smaller: the Bind parameter limit (32,767, not 65,535); unlogged tables
  are told by their persistence (PostgreSQL 17 and later give them the
  kind of an ordinary table — found by the test on a PostgreSQL 19); the
  old database tests no longer carry a shell's account variables into the
  migration runner; the statements here that were more than the code did
  were cut back to what it does.
