// The one-time copy of the account database (scripts/copy-account-database
// .mjs) between two REAL databases on the Postgres DATABASE_URL names
// (skipped without it). Both are made by the real migrations; the old one is
// seeded by hand with what a copy can get wrong — a timestamp with
// microseconds, a whole number too large for JavaScript's, JSON, an empty
// string next to a null, a name with quotes, a backslash, a new line and an
// emoji, a table whose key is two columns, a sequence with a hole in it, more
// rows than one statement carries, and a row the migrations themselves seed.
// The new one keeps another time zone by default. What comes out is compared
// with Postgres's own text of every row, not with the copy's word for it.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getStore } from "@/lib/store";

const server = process.env.DATABASE_URL;
const scripts = join(dirname(fileURLToPath(import.meta.url)), "..", "scripts");

const tag = randomBytes(6).toString("hex");
const legacyName = `deeparzak_copy_from_${tag}`;
const accountName = `deeparzak_copy_to_${tag}`;
const addressOf = (database: string) => {
  const url = new URL(server!);
  url.pathname = `/${database}`;
  return url.toString();
};

const MICROS = "2026-12-27 05:20:37.123456+00";
// 2^53 + 1: a number JavaScript cannot hold, so one that came back as a
// JavaScript number would come back different.
const TOO_BIG_FOR_JAVASCRIPT = "9007199254740993";
const LABEL = 'Ann "Джи😀" \\ {a,b},\nNULL 123';
// More than three statements' worth for the widest-seeded table.
const MANY_ROWS = 2_500;

/** This process's environment without anything that names an account database or a platform. */
const plainEnv: NodeJS.ProcessEnv = { ...process.env };
for (const key of Object.keys(plainEnv)) {
  if (key.startsWith("ACCOUNT_") || key === "VERCEL_ENV") delete plainEnv[key];
}

function run(script: string, extra: Record<string, string | undefined>, timeout = 60_000) {
  const result = spawnSync(process.execPath, [join(scripts, script)], {
    encoding: "utf8",
    env: { ...plainEnv, ...extra } as NodeJS.ProcessEnv,
    timeout,
  });
  expect(result.error).toBeUndefined();
  return { status: result.status, out: result.stdout, err: result.stderr };
}

function copy(overrides: Record<string, string | undefined> = {}) {
  return run("copy-account-database.mjs", {
    ACCOUNT_COPY_LEGACY: "1",
    DATABASE_URL: addressOf(legacyName),
    ACCOUNT_DATABASE_URL: addressOf(accountName),
    ...overrides,
  }, 60_000);
}

async function open(database: string) {
  const client = new pg.Client({ connectionString: addressOf(database) });
  await client.connect();
  await client.query("SET TIME ZONE 'UTC'");
  return client;
}

async function seed(client: pg.Client) {
  await client.query(
    `INSERT INTO installations (installation_id, public_key_b58, created_at) VALUES
       ('copy-inst-1', 'key-1', $1::timestamptz),
       ('copy-inst-2', 'key-2', now())`,
    [MICROS],
  );
  await client.query(
    `INSERT INTO account_users (user_id, user_name, password_hash, display_name, created_at)
     VALUES ('copy-user', 'copy@example.test', 'scrypt$65536$8$1$c2FsdA$aGFzaA', $1, $2::timestamptz)`,
    [LABEL, MICROS],
  );
  // An empty label against one with everything in it, and a null next to a time.
  await client.query(
    `INSERT INTO account_machines (user_id, installation_id, label, status, approved_at)
     VALUES ('copy-user', 'copy-inst-1', '', 'active', NULL),
            ('copy-user', 'copy-inst-2', $1, 'revoked', $2::timestamptz)`,
    [LABEL, MICROS],
  );
  await client.query(
    `INSERT INTO account_machine_updates (installation_id, app_version, ordered_at, ordered_by, ordered_version, state, note)
     VALUES ('copy-inst-1', '0.21.0', $1::timestamptz, 'copy-user', '0.22.0', 'ordered', $2)`,
    [MICROS, LABEL],
  );
  // A sequence with a hole in it — 1, 2 and 3 are taken and 2 is removed — and
  // then far more rows than one statement carries.
  await client.query(
    `INSERT INTO rendezvous (to_peer_id, from_peer_id, kind, payload, received_at) VALUES
       ('to', 'from', 'offer', 'one', $1::timestamptz),
       ('to', 'from', 'offer', $2, now()),
       ('to', 'from', 'answer', '{"a": 1, "b": [null, "x"]}', now())`,
    [MICROS, LABEL],
  );
  await client.query("DELETE FROM rendezvous WHERE id = 2");
  await client.query(
    `INSERT INTO rendezvous (to_peer_id, from_peer_id, kind, payload, received_at)
     SELECT 'to', 'from', 'offer', g::text, $1::timestamptz FROM generate_series(1, $2::int) g`,
    [MICROS, MANY_ROWS],
  );
  await client.query(
    `INSERT INTO model_requests (artifact_sha256, hf_repo, hf_revision, artifact_path, artifact_bytes,
                                  quant_method, quant_bits, display_name, note, resolved_at, resolution)
     VALUES ('sha-copy', 'org/repo', 'rev', 'path/to/file', $1::bigint, 'none', 4, $2, '', NULL, 'promoted')`,
    [TOO_BIG_FOR_JAVASCRIPT, "A model with a longer name"],
  );
  // A key of two columns, with rows that share one of the two.
  await client.query(
    `INSERT INTO granted_accounting (receipt_digest, peer_id, installation_id, profile_id,
                                     endpoint_seconds, verified_tokens, granted_at)
     VALUES ('digest-1', 'peer-1', 'copy-inst-1', 'msp1:a', 60, $1::bigint, $2::timestamptz),
            ('digest-1', 'peer-2', 'copy-inst-2', 'msp1:b', 61, 7, $2::timestamptz),
            ('digest-2', 'peer-1', 'copy-inst-1', 'msp1:a', 62, 8, $2::timestamptz)`,
    [TOO_BIG_FOR_JAVASCRIPT, MICROS],
  );
  await client.query(
    `INSERT INTO peer_leases (lease_id, installation_id, peer_id, profiles, addresses, max_slots,
                              last_heartbeat_at, expires_at)
     VALUES ('lease-copy', 'copy-inst-1', 'peer-1', '["msp1:a", "msp1:b"]', $1::jsonb, 8, $2::timestamptz, $2::timestamptz)`,
    [JSON.stringify(["/ip4/1.2.3.4/tcp/4001", LABEL]), MICROS],
  );
  await client.query(
    `INSERT INTO peer_notices (lease_id, notice, created_at)
     VALUES ('lease-copy', $1::jsonb, $2::timestamptz), ('lease-copy', $3::jsonb, $2::timestamptz)`,
    [
      JSON.stringify({ b: 1, a: ["x", null], s: LABEL }),
      MICROS,
      JSON.stringify({ a: { deep: [1, 2, { z: null }] }, n: TOO_BIG_FOR_JAVASCRIPT }),
    ],
  );
  // The one row the migrations seed themselves, changed since.
  await client.query("UPDATE catalog_state SET version = 5");
}

/** Postgres's own text of every row of a table, sorted the same way on both sides. */
async function textOf(client: pg.Client, table: string) {
  const result = await client.query(`SELECT "row"::text AS text FROM "${table}" AS "row" ORDER BY 1`);
  return result.rows.map((row) => row.text as string);
}

async function tablesOf(client: pg.Client) {
  // The two the copy does not carry: what the migrations applied, and its own
  // signature — both checked on their own below.
  const result = await client.query(
    `SELECT tablename FROM pg_catalog.pg_tables
     WHERE schemaname = 'public' AND tablename NOT IN ('schema_migrations', 'account_database_origin') ORDER BY 1`,
  );
  return result.rows.map((row) => row.tablename as string);
}

/** Every sequence's own row: the last value, and whether it was handed out. */
async function sequencesOf(client: pg.Client) {
  const names = await client.query(
    `SELECT c.relname FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind = 'S' ORDER BY 1`,
  );
  const states = [];
  for (const { relname } of names.rows) {
    const state = await client.query(
      `SELECT last_value::text AS last_value, is_called::text AS is_called FROM "public"."${relname}"`,
    );
    states.push({ name: relname, ...state.rows[0] });
  }
  return states;
}

async function countIn(client: pg.Client, table: string) {
  return (await client.query(`SELECT count(*)::int AS n FROM "${table}"`)).rows[0].n as number;
}

describe.skipIf(!server)("The one-time copy of the account database", () => {
  let admin: pg.Client;
  let legacy: pg.Client;
  let account: pg.Client;
  // PgStore has no close(); its pool is reached by name so the databases can
  // be dropped under it without a connection being cut mid-idle.
  const stores: { _pool: pg.Pool | null }[] = [];

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: server });
    await admin.connect();
    for (const name of [legacyName, accountName]) {
      await admin.query(`CREATE DATABASE "${name}"`);
      const made = run("migrate.mjs", { DATABASE_URL: addressOf(name) });
      expect(made.status, made.err).toBe(0);
      expect(made.out).toMatch(/apply 0019_database_origin\.sql/);
    }
    legacy = await open(legacyName);
    account = await open(accountName);
    await seed(legacy);
    // The new database keeps another time zone than the old one by default.
    await account.query(`ALTER DATABASE "${accountName}" SET TimeZone TO 'America/New_York'`);
  }, 120_000);

  afterAll(async () => {
    await legacy?.end();
    await account?.end();
    for (const store of stores) await store._pool?.end();
    if (admin) {
      for (const name of [legacyName, accountName]) {
        await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`).catch(() => {});
      }
      await admin.end();
    }
  }, 60_000);

  it("is skipped, with exit 0, while the deployment does not carry the flag — and touches nothing", () => {
    const { status, out } = copy({ ACCOUNT_COPY_LEGACY: undefined });
    expect(status).toBe(0);
    expect(out.trim()).toBe("skipped (ACCOUNT_COPY_LEGACY is not 1)");
  }, 60_000);

  it("is skipped outside a production build on the hosting platform, flag set", () => {
    for (const VERCEL_ENV of ["preview", "development"]) {
      const { status, out } = copy({ VERCEL_ENV });
      expect(status).toBe(0);
      expect(out.trim()).toBe("skipped (not a production build)");
    }
  }, 60_000);

  it("refuses when the old database is not named", () => {
    const { status, err } = copy({ DATABASE_URL: undefined });
    expect(status).toBe(1);
    expect(err).toMatch(/DATABASE_URL — the database to copy from — is not set/);
  }, 60_000);

  it("refuses when the new database is not named", () => {
    const { status, err } = copy({ ACCOUNT_DATABASE_URL: undefined });
    expect(status).toBe(1);
    expect(err).toMatch(/ACCOUNT_DATABASE_URL — the database to copy to — is not set/);
  }, 60_000);

  it("refuses when both names are one database", () => {
    const { status, err } = copy({ DATABASE_URL: addressOf(accountName) });
    expect(status).toBe(1);
    expect(err).toMatch(/name the same database/);
  }, 60_000);

  it("refuses a new database behind the old one, and writes nothing", async () => {
    await account.query(`DELETE FROM schema_migrations WHERE name = '0009_machine_seen.sql'`);
    const { status, err } = copy();
    expect(status).toBe(1);
    expect(err).toMatch(/has not applied 0009_machine_seen\.sql/);
    await account.query(`INSERT INTO schema_migrations (name) VALUES ('0009_machine_seen.sql')`);
  }, 60_000);

  it("refuses a table here whose columns are not the old database's", async () => {
    await account.query(`ALTER TABLE account_users ADD COLUMN extra integer`);
    const { status, err } = copy();
    expect(status).toBe(1);
    expect(err).toMatch(/table "account_users" does not have the same columns here as in the old database/);
    await account.query(`ALTER TABLE account_users DROP COLUMN extra`);
  }, 60_000);

  it("refuses what it does not handle in the old database, rather than skipping it", async () => {
    const cases: [string, string, string, RegExp][] = [
      ["an unlogged table", `CREATE UNLOGGED TABLE zz_unlogged (id int)`, `DROP TABLE zz_unlogged`, /not plain tables, and so not copied: zz_unlogged/],
      ["a materialized table", `CREATE MATERIALIZED VIEW zz_mv AS SELECT 1 AS n`, `DROP MATERIALIZED VIEW zz_mv`, /not plain tables, and so not copied: zz_mv/],
      ["a table that refers to itself", `CREATE TABLE zz_self (id int PRIMARY KEY, parent int REFERENCES zz_self (id))`, `DROP TABLE zz_self`, /table "zz_self" refers to itself/],
      [
        "a circle of foreign keys",
        `CREATE TABLE zz_circle_b (id int PRIMARY KEY, other int);
         CREATE TABLE zz_circle_a (id int PRIMARY KEY, other int REFERENCES zz_circle_b (id));
         ALTER TABLE zz_circle_b ADD CONSTRAINT zz_circle_b_other_fkey FOREIGN KEY (other) REFERENCES zz_circle_a (id)`,
        `DROP TABLE zz_circle_a, zz_circle_b`,
        /foreign keys form a circle among: zz_circle_a, zz_circle_b/,
      ],
    ];
    for (const [what, make, unmake, message] of cases) {
      await legacy.query(make);
      const { status, err } = copy();
      expect(err, what).toMatch(message);
      expect(status, what).toBe(1);
      await legacy.query(unmake);
    }
  }, 60_000);

  it("refuses a database that was written to before any copy — and removes nothing", async () => {
    await account.query(`INSERT INTO installations (installation_id, public_key_b58) VALUES ('written-before-copy', 'key')`);
    await account.query(`CREATE TABLE zz_only_here (id int)`);
    await account.query(`INSERT INTO zz_only_here VALUES (1), (2)`);
    // Even the one row the migrations seed, once it is no longer what they wrote.
    await account.query(`UPDATE catalog_state SET version = 7`);
    const { status, err, out } = copy();
    expect(status).toBe(1);
    expect(err).toMatch(
      /has been written to, and no copy signed it: catalog_state \(1 rows\), installations \(1 rows\), zz_only_here \(2 rows\)/,
    );
    expect(out).not.toMatch(/copied/);

    expect(await countIn(account, "installations")).toBe(1);
    expect((await account.query(`SELECT installation_id FROM installations`)).rows[0].installation_id).toBe("written-before-copy");
    expect(await countIn(account, "zz_only_here")).toBe(2);
    // What the migrations seeded is as it was, and nothing is signed.
    expect((await account.query(`SELECT version::text AS v FROM catalog_state`)).rows[0].v).toBe("7");
    expect(await countIn(account, "account_database_origin")).toBe(0);

    await account.query(`UPDATE catalog_state SET version = 1`);
    await account.query(`DELETE FROM installations`);
    await account.query(`DROP TABLE zz_only_here`);
  }, 60_000);

  it("keeps nothing of a copy that fails half-way", async () => {
    // A column too narrow for one old row: the copy gets past its first
    // tables, meets this one, and fails. What it had written must be gone.
    await account.query(`ALTER TABLE model_requests ALTER COLUMN display_name TYPE varchar(3)`);
    const { status, err } = copy();
    expect(status).toBe(1);
    expect(err).toMatch(/value too long for type character varying\(3\)/);
    await account.query(`ALTER TABLE model_requests ALTER COLUMN display_name TYPE varchar(160)`);

    expect(await countIn(account, "installations")).toBe(0);
    // ...and what the migrations seeded is back, exactly as it was.
    expect((await account.query(`SELECT version::text AS v FROM catalog_state`)).rows[0].v).toBe("1");
    expect(await countIn(account, "account_database_origin")).toBe(0);
  }, 60_000);

  it("leaves a new database without a row to its name", async () => {
    for (const table of await tablesOf(legacy)) {
      if (table === "catalog_state") continue;
      expect(await countIn(account, table), table).toBe(0);
    }
  }, 60_000);

  it("is the one getStore() reads once ACCOUNT_DATABASE_URL names it", async () => {
    const saved = { legacy: process.env.DATABASE_URL, account: process.env.ACCOUNT_DATABASE_URL };
    try {
      process.env.DATABASE_URL = addressOf(legacyName);
      process.env.ACCOUNT_DATABASE_URL = addressOf(accountName);
      // The account database has no such row yet; the old one does.
      const byAccountName = getStore();
      stores.push(byAccountName as unknown as { _pool: pg.Pool | null });
      expect(await byAccountName.getInstallation("copy-inst-1")).toBeNull();
      delete process.env.ACCOUNT_DATABASE_URL;
      const byOldName = getStore();
      stores.push(byOldName as unknown as { _pool: pg.Pool | null });
      expect(await byOldName.getInstallation("copy-inst-1")).toMatchObject({ installationId: "copy-inst-1" });
    } finally {
      if (saved.legacy === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = saved.legacy;
      if (saved.account === undefined) delete process.env.ACCOUNT_DATABASE_URL;
      else process.env.ACCOUNT_DATABASE_URL = saved.account;
    }
  }, 60_000);

  it("is migrated by ACCOUNT_DATABASE_URL too, with DATABASE_URL pointing nowhere", () => {
    const { status, out } = run("migrate.mjs", {
      DATABASE_URL: "postgres://nobody@127.0.0.1:1/none",
      ACCOUNT_DATABASE_URL: addressOf(accountName),
    });
    expect(status).toBe(0);
    expect(out).toMatch(/skip 0001_init\.sql \(already applied\)/);
  }, 60_000);

  it("copies every row as the text it was, tables in the order their foreign keys need", async () => {
    const { status, out, err } = copy();
    expect(status, err).toBe(0);
    expect(out).toMatch(/copy account_machines: 2 rows /);
    expect(out).toMatch(new RegExp(`copy rendezvous: ${MANY_ROWS + 2} rows `));
    expect(out).toMatch(/copied \d+ tables, \d+ rows and \d+ sequences; every table read back equal/);
    expect(out).not.toMatch(/schema_migrations|account_database_origin/);

    // Postgres's own text of every row, table by table, against the old one.
    const tables = await tablesOf(legacy);
    for (const table of tables) {
      expect(await textOf(account, table), table).toEqual(await textOf(legacy, table));
    }
    expect(tables).toEqual(expect.arrayContaining(["installations", "peer_notices", "user_sessions"]));
    expect((await textOf(account, "catalog_state"))[0]).toBe("(t,5)");

    // The kinds of value the copy could have lost.
    const time = await account.query(`SELECT created_at::text AS t FROM installations WHERE installation_id = 'copy-inst-1'`);
    expect(time.rows[0].t).toBe(MICROS);
    const big = await account.query(`SELECT artifact_bytes::text AS n FROM model_requests`);
    expect(big.rows[0].n).toBe(TOO_BIG_FOR_JAVASCRIPT);
    const labels = await account.query(
      `SELECT label, label = '' AS empty, label IS NULL AS is_null FROM account_machines ORDER BY installation_id`,
    );
    expect(labels.rows[0]).toEqual({ label: "", empty: true, is_null: false });
    expect(labels.rows[1]).toEqual({ label: LABEL, empty: false, is_null: false });
    const nulls = await account.query(`SELECT note, note IS NULL AS note_null, resolved_at FROM model_requests`);
    expect(nulls.rows[0]).toEqual({ note: "", note_null: false, resolved_at: null });
    const json = await account.query(`SELECT notice FROM peer_notices ORDER BY notice_id`);
    expect(json.rows[0].notice).toEqual({ b: 1, a: ["x", null], s: LABEL });
    expect(json.rows[1].notice).toEqual({ a: { deep: [1, 2, { z: null }] }, n: TOO_BIG_FOR_JAVASCRIPT });
  }, 60_000);

  it("leaves every sequence where the old database has it, hole and all", async () => {
    const before = await sequencesOf(legacy);
    expect(await sequencesOf(account)).toEqual(before);
    const hole = before.find((state) => state.name === "rendezvous_id_seq")!;
    expect(Number(hole.last_value)).toBe(MANY_ROWS + 3);
    expect(hole.is_called).toBe("true");

    const next = await account.query(
      `INSERT INTO rendezvous (to_peer_id, from_peer_id, kind, payload) VALUES ('to', 'from', 'offer', 'after') RETURNING id::text AS id`,
    );
    expect(next.rows[0].id).toBe(String(Number(hole.last_value) + 1));
  }, 60_000);

  it("signs the database it made", async () => {
    const origin = await account.query(
      `SELECT singleton, copied_from, copied_at IS NOT NULL AS signed FROM account_database_origin`,
    );
    expect(origin.rows).toEqual([{ singleton: true, copied_from: "DATABASE_URL", signed: true }]);
  }, 60_000);

  it("never runs again against that database, and changes nothing when asked to", async () => {
    const before = await countIn(account, "rendezvous");
    const { status, err, out } = copy();
    expect(status).toBe(1);
    expect(err).toMatch(/has been the account database since .*when a copy was made here/);
    expect(out).not.toMatch(/copied/);
    expect(await countIn(account, "rendezvous")).toBe(before);
  }, 60_000);
});
