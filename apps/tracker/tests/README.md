# Tracker tests

`npm test` (vitest, node environment) covers docs/acceptance/phase-1.md A–H
against MemoryStore, plus the Phase B endpoints (DESIGN.md):

- `crypto-vectors.test.ts` — ADR-011 golden-vector parity with
  protocol/vectors (TS/Rust/validator triple parity), canonical JSON, base58,
  eligibility-lease serialization round-trip.
- `schema-ddl.test.ts` — A1 (no-DB migrate path), A2 (forbidden column names,
  no unbounded text, enumerated jsonb set), A3 (timestamptz everywhere).
- `public.test.ts` — B1/B2/B3, F5.
- `enrollment.test.ts` — C1–C5 + register validation.
- `lifecycle.test.ts` — D1–D6 (row-aging via injectable clock; no timers).
- `tokens.test.ts` — E1–E3 (shape/binding/TTL cap/signature, no_capability,
  record-level expiry past the grace window).
- `abuse.test.ts` — F1–F7 (rate limits, 413, redacted logging, inference-
  shaped rejection, enrollment flood, cheap garbage rejection).
- `admin.test.ts` — G1/G2.
- `phaseb.test.ts` — /peers/lease, /session-authorize, /receipt, /audit,
  rendezvous, notices.
- `meta.test.ts` — H2 (no runtime/model references), no background timers,
  protocol-version parity, frozen-constant bands.

The Postgres suites (`pg-enrollment.test.ts`, `account-store-pg.test.ts`) run
PgStore against real Postgres via DATABASE_URL — `describe.skipIf` locally,
and in full inside CI's `integration-postgres` job (which migrates first).
`npm run db:migrate` applies `migrations/*.sql` in order when a database is
named (`ACCOUNT_DATABASE_URL`, else `DATABASE_URL`) and no-ops otherwise.

- `account-database.test.ts` — which database the server uses
  (`lib/account-database.mjs`): the old name alone, the new one winning, a
  pinned certificate, one that is not a certificate; and that the migration
  runner follows the same setting. No database needed.
- `copy-account-database-pg.test.ts` — the one-time copy
  (`scripts/copy-account-database.mjs`) between two real databases it makes
  on the Postgres DATABASE_URL names, both by the real migrations: every
  kind of value a copy can lose, more rows than one statement carries, the
  sequences, a copy that fails half-way, and each way it refuses — a
  database that was written to, one that is behind, one already signed,
  a non-production build, a table it does not handle.
- `browser-rust-vectors.test.ts` — the website client against the known-answer
  vectors of onlyhumans-core, the Rust the computers run (kept beside it as
  `vectors-from-rust.txt`, made by `cargo test -p onlyhumans_core --test
  vectors`): identity, the account's room, a direct-message room, the proof and
  voucher of a Join, every envelope shape (a computer's bare `"Ack"` included),
  a delivered and an invited key, a rotation into a second epoch — and, on
  the wires both share, the proof a browser registers with and the hub's own
  (a registration, a mailbox item and a drain: canonical, signature, body
  and path).
- `browser-handoff.test.ts` — the landing's sign-in box and the browser
  client's taking of it (lib/browser/handoff.ts, since 2026-12-27): the
  hand is taken once and only while fresh, one hand per document; and, read
  off the two pages' source, that the landing's box sends nothing, keeps
  nothing, runs no timer and cannot turn a password into an address without
  script, and that /remote signs in by one path for the typed and the
  handed fields. No database needed.
- `database-env.ts` (not a test) — the environment for a script a test
  spawns that must see the test database only: nothing from the shell that
  names the account database is carried along.
