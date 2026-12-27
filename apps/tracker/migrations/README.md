# Tracker migrations

Forward-only SQL files, applied in order by `npm run db:migrate` (records
applied files in `schema_migrations`; skips cleanly with exit 0 when no
database is named — see "Where the database is" below). Applied inside one
transaction per file.

- `0001_init.sql` — full Phase B schema: users, installations, peer_keys,
  model_profiles (+ catalog_state), license_acceptances, peer_leases,
  peer_observations, hosting_challenges, capability_tokens, job_receipts,
  blocked_peers, release_channels, nonces, rate_counters, rendezvous,
  device_codes, sessions, peer_notices, peer_audit_state,
  session_authorizations.
- `0019_database_origin.sql` — one row says that this database's data was
  copied, and when (see "Where the database is" below).

Rules (asserted by tests/schema-ddl.test.ts):

- No column anywhere stores prompt or completion text; no column name contains
  a forbidden token and no unbounded `text` columns exist (varchar(n) +
  enumerated jsonb only).
- Every timestamp is `timestamptz` UTC and named `*_at`.
- Lease expiry works by row aging (timestamp comparison against the injected
  clock), never by a background process.

## Where the database is

Since 2026-12-27 the account database is a Postgres on the owner's own
machine, and the account server reaches it over TLS against a pinned
certificate (ADR-047). `lib/account-database.mjs` names it, in one place,
for the server's store (`getStore()`), for the migration runner and for the
copy below. All three variables below are **Production only** — and so must
`DATABASE_URL` be, where it names the old database: a preview or a development
build that saw it would fail at its first step, refused as a remote database
without a certificate.

| variable | meaning |
|---|---|
| `ACCOUNT_DATABASE_URL` | the account database. Wins over `DATABASE_URL` when set. Must carry no TLS parameter of its own (`sslmode`, `sslrootcert`, ...) — see below. |
| `ACCOUNT_DATABASE_CA_B64` | base64 of the certificate the server must present. With it the connection is checked against that certificate and the name in the address. |
| `DATABASE_URL` | what every tool looks for by default: CI, a local run. In production it still names the OLD database (Neon), which the copy does not write to. |
| `ACCOUNT_COPY_LEGACY` | `1` for exactly ONE production deployment — the move itself. Remove it after. |

**The certificate is checked, or nothing is talked to.** node-postgres lets
TLS parameters in the address REPLACE a certificate given beside it —
`sslmode=no-verify` would drop the check and connect all the same. So with a
certificate pinned, an address that carries any is refused. And on the
hosting platform (`VERCEL_ENV` is set) a database on another machine with no
certificate is refused too: it would be reached without checking who answers
— and it is what a deployment does whose `ACCOUNT_DATABASE_URL` went missing,
quietly serving and writing the old database. A failed build is better. In
production with no database named at all, the same: the server would
otherwise run on its in-memory store. A database on this machine (a local
run, CI) needs no certificate, as before.

**The move.** `npm run db:copy-legacy` is the LAST step of the build
(`vercel.json`), so that the window in which the previous deployment still
writes to the old database is as short as a build allows. It copies the old
database (`DATABASE_URL`) into the new one out of one snapshot and into one
transaction, every value as the text Postgres prints it; it reads every
table back and fails the build on any difference. What it promises, and what
it refuses, is in the header of `scripts/copy-account-database.mjs`.

**Three rules.**

- Only a production build runs the copy; elsewhere on the platform it is
  skipped.
- It runs only against a database that is provably new: no row in
  `account_database_origin`, and every table empty but for exactly what the
  migrations seed. It empties nothing. A database that was written to — by
  a deployment that served from it before its copy — is refused and left as
  it is, because those rows may matter and only a person can decide.
- A copy that committed has signed the database (`account_database_origin`,
  migration 0019) and never runs against it again. A build that failed
  BEFORE the commit simply runs again; one that failed after it needs the
  flag removed, and its data is already there. Never run
  `migrations-rollback/rollback-0019.sql` on the database that is the
  account database.

So a deployment must not be given `ACCOUNT_DATABASE_URL` with neither the
flag nor a finished copy behind it: the copy is what makes the new database,
and without it the deployment would serve an empty one.

**Back to the old database.** Promote the deployment from before the move:
it reads and writes the old database, which the copy does not write to. Rows
written to the new database since are not in the old one.
