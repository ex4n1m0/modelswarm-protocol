// Copies the account database from where it was to where it is now. Once.
//
// The account database moved on 2026-12-27 — from Neon, whose free plan
// stops a project after 100 compute-hours a month, to the owner's own
// machine (lib/account-database.mjs names which). This is the move's last
// step: it runs at the END of the build (`npm run db:copy-legacy`), and only
// while the deployment carries ACCOUNT_COPY_LEGACY=1.
//
//   DATABASE_URL          the database to copy FROM — the old one, which the
//                         previous deployment is still serving from
//   ACCOUNT_DATABASE_URL  the database to copy TO — the new one, which this
//                         build's migrations have just created and nothing
//                         has written to yet
//
// Why last: the old deployment keeps writing to the old database until this
// one is live. A sign-up or a sign-in inside that window lands only in the
// old database, and the shorter the window, the fewer can.
//
// What it promises:
//   - Every value travels as the text Postgres prints it — microseconds,
//     JSON, large numbers, an empty string against a null — and goes back in
//     as that same text. Nothing is parsed into a JavaScript type on the
//     way.
//   - All of it comes out of ONE snapshot of the old database, read in a
//     read-only transaction, and goes into the new one inside ONE
//     transaction, tables in the order their foreign keys need.
//   - Every table is read back from the new database and compared row for
//     row with the old one; the sequences are set to the old ones' state and
//     read back too. Any difference fails the build, and a failed build has
//     changed nothing there: the transaction is rolled back.
//   - It empties nothing. It runs only against a database that is provably
//     new: no copy has signed it (no row in account_database_origin,
//     migration 0019), and every table is empty but for what the migrations
//     themselves seed. A database that holds anything else was written to —
//     by a deployment that served from it before its copy — and is refused
//     and left exactly as it is.
//   - A copy that fails is rolled back whole, so a build that failed simply
//     runs again. A copy that COMMITTED has signed the database, and a
//     further run is refused on purpose: the flag has to go. (So a
//     deployment must not be given ACCOUNT_DATABASE_URL with neither the
//     flag nor a finished copy behind it: this script is what makes the new
//     database, and without it the deployment would serve an empty one.)
//   - Only a production build runs it. Elsewhere on the hosting platform
//     (VERCEL_ENV is set to something else) it is skipped; with VERCEL_ENV
//     unset — a local run, a test — it runs.
//
// Only what the migrations make is handled: plain tables in the schema
// `public`. Anything else there — a partitioned, unlogged, foreign or
// materialized table — stops the copy rather than being skipped.
//
// It prints a count and a short fingerprint per table, never a credential.

import { createHash } from "node:crypto";
import { accountDatabaseClientOptions } from "../lib/account-database.mjs";

const SCHEMA = "public";
const MIGRATIONS = "schema_migrations";
const ORIGIN = "account_database_origin";
// What the migrations themselves put into tables, as the text Postgres
// prints each row: 0001's one row in catalog_state. A table may hold exactly
// this and nothing else — it is then replaced by the old database's rows (or
// left, where the old database has no such table); any other row means the
// database was written to, and the copy refuses. A migration that seeds
// another table must be added here, or the copy refuses a fresh database
// until it is.
const SEEDED = { catalog_state: ['["t","1"]'] };

/** Whether a table holds exactly what the migrations put into it. */
function holdsOnlySeed(name, rows) {
  const seed = SEEDED[name];
  if (!seed) return false;
  const lines = rows.map((values) => JSON.stringify(values)).sort();
  return lines.length === seed.length && lines.every((line, i) => line === seed[i]);
}
// The Bind message counts its parameters in 16 bits.
const MAX_PARAMETERS = 32_767;
const ROWS_PER_STATEMENT = 1_000;

class Refused extends Error {}

function refuse(message) {
  throw new Refused(message);
}

const quote = (name) => `"${name.replace(/"/g, '""')}"`;

const TABLES_SQL = `
  SELECT c.oid::text AS oid, c.relname AS name
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = $1 AND c.relkind = 'r' AND NOT c.relispartition
    AND c.relname NOT IN ($2, $3)
  ORDER BY c.relname`;

// Not a plain, permanent table. An unlogged one is told by its persistence,
// not its kind: PostgreSQL 17 and later give it the kind of an ordinary table.
const NOT_PLAIN_SQL = `
  SELECT c.relname AS name
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = $1
    AND (c.relkind IN ('p', 'm', 'f') OR c.relispartition OR c.relpersistence <> 'p')
    AND c.relname NOT IN ($2, $3)
  ORDER BY c.relname`;

const FOREIGN_KEYS_SQL = `
  SELECT conrelid::text AS child, confrelid::text AS parent
  FROM pg_catalog.pg_constraint
  WHERE contype = 'f' AND connamespace = $1::regnamespace`;

const COLUMNS_SQL = `
  SELECT attname AS name
  FROM pg_catalog.pg_attribute
  WHERE attrelid = $1::oid AND attnum > 0 AND NOT attisdropped
  ORDER BY attnum`;

const TABLE_OID_SQL = `
  SELECT c.oid::text AS oid
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = $1 AND c.relname = $2`;

const SEQUENCE_NAMES_SQL = `
  SELECT c.relname AS name
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = $1 AND c.relkind = 'S'
  ORDER BY c.relname`;

// The same session settings on both sides, so that the text read from one
// is what the other prints for the same value — whatever each database or
// role keeps by default.
const SESSION_SQL = "SET TIME ZONE 'UTC'; SET DATESTYLE TO 'ISO, YMD'; SET search_path TO public";

/** Two addresses naming one database: same machine, same port, same name. */
function sameDatabase(a, b) {
  if (a === b) return true;
  let x;
  let y;
  try {
    x = new URL(a);
    y = new URL(b);
  } catch {
    return false;
  }
  const name = (url) => decodeURIComponent(url.pathname.slice(1));
  return (
    x.hostname.toLowerCase() === y.hostname.toLowerCase() &&
    (x.port || "5432") === (y.port || "5432") &&
    name(x) === name(y)
  );
}

/** Tables in the order their foreign keys allow: what a row refers to first. */
function orderByForeignKeys(tables, foreignKeys) {
  const copied = new Set(tables.map((table) => table.oid));
  const nameOf = new Map(tables.map((table) => [table.oid, table.name]));
  const refersTo = new Map(tables.map((table) => [table.oid, new Set()]));
  for (const { child, parent } of foreignKeys) {
    if (!copied.has(child) || !copied.has(parent)) continue;
    if (child === parent) refuse(`table "${nameOf.get(child)}" refers to itself; its rows cannot be ordered here`);
    refersTo.get(child).add(parent);
  }
  const order = [];
  const placed = new Set();
  let waiting = tables;
  while (waiting.length > 0) {
    const ready = waiting.filter((table) => [...refersTo.get(table.oid)].every((oid) => placed.has(oid)));
    if (ready.length === 0) {
      refuse(`foreign keys form a circle among: ${waiting.map((table) => table.name).join(", ")}`);
    }
    for (const table of ready) {
      order.push(table);
      placed.add(table.oid);
    }
    waiting = waiting.filter((table) => !placed.has(table.oid));
  }
  return order;
}

/** Rows as lines in a fixed order, so two tables can be compared exactly. */
function fingerprint(rows) {
  const lines = rows.map((values) => JSON.stringify(values)).sort();
  const hash = createHash("sha256").update(lines.join("\n")).digest("hex").slice(0, 16);
  return { count: rows.length, lines, hash };
}

function sameRows(a, b) {
  return a.count === b.count && a.lines.every((line, i) => line === b.lines[i]);
}

/** How many rows of `a` have no twin left in `b` (rows can repeat). */
function difference(a, b) {
  const there = new Map();
  for (const line of b.lines) there.set(line, (there.get(line) ?? 0) + 1);
  let extra = 0;
  for (const line of a.lines) {
    const left = there.get(line) ?? 0;
    if (left > 0) there.set(line, left - 1);
    else extra += 1;
  }
  return extra;
}

/** Everything the old database holds, out of one snapshot, as text. */
async function readLegacy(client) {
  const notPlain = (await client.query(NOT_PLAIN_SQL, [SCHEMA, MIGRATIONS, ORIGIN])).rows.map((row) => row.name);
  if (notPlain.length > 0) {
    refuse(`not plain tables, and so not copied: ${notPlain.join(", ")}`);
  }
  const tables = (await client.query(TABLES_SQL, [SCHEMA, MIGRATIONS, ORIGIN])).rows;
  const foreignKeys = (await client.query(FOREIGN_KEYS_SQL, [SCHEMA])).rows;
  const order = orderByForeignKeys(tables, foreignKeys);
  const data = [];
  for (const { oid, name } of order) {
    const columns = (await client.query(COLUMNS_SQL, [oid])).rows.map((row) => row.name);
    const result = await client.query(`SELECT ${columns.map(quote).join(", ")} FROM ${quote(SCHEMA)}.${quote(name)}`);
    data.push({ name, columns, rows: result.rows.map((row) => columns.map((column) => row[column])) });
  }
  const sequences = await readSequences(client);
  const migrations = (await client.query(`SELECT name FROM ${quote(SCHEMA)}.${quote(MIGRATIONS)}`)).rows.map((row) => row.name);
  return { data, sequences, migrations };
}

/** Rows from a table here, in the column order of the table they are compared with. */
async function rowsHere(client, name, columns) {
  const found = (await client.query(TABLE_OID_SQL, [SCHEMA, name])).rows;
  if (found.length === 0) refuse(`there is no table "${name}" in this database`);
  const here = (await client.query(COLUMNS_SQL, [found[0].oid])).rows.map((row) => row.name);
  const wanted = [...columns].sort();
  if (JSON.stringify(here.slice().sort()) !== JSON.stringify(wanted)) {
    refuse(
      `table "${name}" does not have the same columns here as in the old database: ` +
        `here "${here.join(", ")}"; there "${columns.join(", ")}"`,
    );
  }
  const result = await client.query(`SELECT * FROM ${quote(SCHEMA)}.${quote(name)}`);
  return result.rows.map((row) => columns.map((column) => row[column]));
}

async function insertRows(client, name, columns, rows) {
  const perStatement = Math.max(1, Math.min(ROWS_PER_STATEMENT, Math.floor(MAX_PARAMETERS / columns.length)));
  for (let at = 0; at < rows.length; at += perStatement) {
    const chunk = rows.slice(at, at + perStatement);
    let parameter = 0;
    const values = chunk
      .map((row) => `(${row.map(() => `$${(parameter += 1)}`).join(", ")})`)
      .join(", ");
    await client.query(
      `INSERT INTO ${quote(SCHEMA)}.${quote(name)} (${columns.map(quote).join(", ")}) VALUES ${values}`,
      chunk.flat(),
    );
  }
}

/** Where every sequence of the schema stands: its last value, and whether that value was handed out. */
async function readSequences(client) {
  const names = (await client.query(SEQUENCE_NAMES_SQL, [SCHEMA])).rows.map((row) => row.name);
  const sequences = [];
  for (const name of names) {
    // Reading a sequence's own row does not take a number from it. A sequence
    // nobody has used yet shows its first value, not called.
    const state = (
      await client.query(`SELECT last_value::text AS last_value, is_called::text AS is_called FROM ${quote(SCHEMA)}.${quote(name)}`)
    ).rows[0];
    sequences.push({ name, ...state });
  }
  return sequences;
}

async function setSequences(client, sequences) {
  for (const { name, last_value, is_called } of sequences) {
    await client.query("SELECT pg_catalog.setval($1, $2, $3)", [`${quote(SCHEMA)}.${quote(name)}`, last_value, is_called]);
  }
}

/** Tables here that the old database does not have and that hold more than a migration's seed. */
async function tablesOnlyHere(client, copied) {
  const names = (await client.query(TABLES_SQL, [SCHEMA, MIGRATIONS, ORIGIN])).rows.map((row) => row.name);
  const extra = [];
  for (const name of names) {
    if (copied.includes(name)) continue;
    const result = await client.query(`SELECT * FROM ${quote(SCHEMA)}.${quote(name)}`);
    const rows = result.rows.map((row) => Object.values(row));
    if (rows.length > 0 && !holdsOnlySeed(name, rows)) extra.push(`${name} (${rows.length} rows)`);
  }
  return extra;
}

async function run() {
  const legacyUrl = process.env.DATABASE_URL;
  const accountUrl = process.env.ACCOUNT_DATABASE_URL;
  if (process.env.ACCOUNT_COPY_LEGACY !== "1") {
    console.log("skipped (ACCOUNT_COPY_LEGACY is not 1)");
    return;
  }
  if (process.env.VERCEL_ENV && process.env.VERCEL_ENV !== "production") {
    console.log("skipped (not a production build)");
    return;
  }
  if (!legacyUrl) refuse("ACCOUNT_COPY_LEGACY is 1, but DATABASE_URL — the database to copy from — is not set");
  if (!accountUrl) refuse("ACCOUNT_COPY_LEGACY is 1, but ACCOUNT_DATABASE_URL — the database to copy to — is not set");
  if (sameDatabase(legacyUrl, accountUrl)) refuse("DATABASE_URL and ACCOUNT_DATABASE_URL name the same database");

  const pg = (await import("pg")).default;
  // Every value as the text Postgres prints it, whatever its type.
  const asText = { getTypeParser: () => (value) => value };
  const legacy = new pg.Client({
    connectionString: legacyUrl,
    types: asText,
    application_name: "deeparzak-copy-from",
    connectionTimeoutMillis: 30_000,
  });
  const account = new pg.Client({
    ...accountDatabaseClientOptions(),
    types: asText,
    application_name: "deeparzak-copy-to",
    connectionTimeoutMillis: 30_000,
  });

  try {
    await legacy.connect();
    await legacy.query(SESSION_SQL);
    await legacy.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    let snapshot;
    try {
      snapshot = await readLegacy(legacy);
    } finally {
      await legacy.query("ROLLBACK").catch(() => {});
    }
    if (snapshot.data.length === 0) refuse("the old database holds no tables in its public schema");

    await account.connect();
    await account.query(SESSION_SQL);
    await account.query("BEGIN");
    try {
      // One copy at a time: a second waits here, and then meets the signature.
      await account.query(`LOCK TABLE ${quote(SCHEMA)}.${quote(ORIGIN)} IN ACCESS EXCLUSIVE MODE`);

      const origin = await account.query(`SELECT copied_at FROM ${quote(SCHEMA)}.${quote(ORIGIN)}`);
      if (origin.rows.length > 0) {
        refuse(
          `this database has been the account database since ${origin.rows[0].copied_at}, when a copy was made here. ` +
            "Remove ACCOUNT_COPY_LEGACY from the deployment: the copy runs once.",
        );
      }
      const applied = new Set(
        (await account.query(`SELECT name FROM ${quote(SCHEMA)}.${quote(MIGRATIONS)}`)).rows.map((row) => row.name),
      );
      const behind = snapshot.migrations.filter((name) => !applied.has(name));
      if (behind.length > 0) refuse(`this database is behind the old one: it has not applied ${behind.join(", ")}`);

      // Nothing was ever written here. Every table has the old database's
      // columns and no rows, but for exactly what the migrations seed; and
      // nothing is here that the old database does not have, beyond a seed.
      const held = new Map();
      const written = [];
      for (const { name, columns } of snapshot.data) {
        held.set(name, await rowsHere(account, name, columns));
        if (!holdsOnlySeed(name, held.get(name)) && held.get(name).length > 0) {
          written.push(`${name} (${held.get(name).length} rows)`);
        }
      }
      written.push(...(await tablesOnlyHere(account, snapshot.data.map((table) => table.name))));
      if (written.length > 0) {
        const shown = written.length > 12 ? `${written.slice(0, 12).join(", ")}, …` : written.join(", ");
        refuse(
          `this database has been written to, and no copy signed it: ${shown}. ` +
            "It may have served already. Nothing was removed: decide about those rows by hand.",
        );
      }
      // The migrations' own rows go — each still exactly what the migration
      // wrote — to be replaced by the old database's.
      for (const { name } of snapshot.data) {
        if (held.get(name).length > 0 && holdsOnlySeed(name, held.get(name))) {
          await account.query(`DELETE FROM ${quote(SCHEMA)}.${quote(name)}`);
        }
      }

      for (const { name, columns, rows } of snapshot.data) await insertRows(account, name, columns, rows);
      await setSequences(account, snapshot.sequences);

      let total = 0;
      for (const { name, columns, rows } of snapshot.data) {
        const wanted = fingerprint(rows);
        const here = fingerprint(await rowsHere(account, name, columns));
        if (!sameRows(wanted, here)) {
          const onlyHere = difference(here, wanted);
          const onlyThere = difference(wanted, here);
          refuse(
            `table "${name}" did not read back equal: ${here.count} rows here against ${wanted.count} in the old database ` +
              `(${onlyHere} only here, ${onlyThere} only there). Nothing was kept.`,
          );
        }
        total += wanted.count;
        console.log(`copy ${name}: ${wanted.count} rows ${wanted.hash}`);
      }
      const sequencesHere = new Map((await readSequences(account)).map((row) => [row.name, row]));
      for (const { name, last_value, is_called } of snapshot.sequences) {
        const here = sequencesHere.get(name);
        if (!here) refuse(`there is no sequence "${name}" in this database`);
        if (here.last_value !== last_value || here.is_called !== is_called) {
          refuse(
            `sequence "${name}" did not read back equal: ${here.last_value}${here.is_called === "true" ? "" : " (not handed out)"} here ` +
              `against ${last_value}${is_called === "true" ? "" : " (not handed out)"} in the old database`,
          );
        }
      }

      await account.query(
        `INSERT INTO ${quote(SCHEMA)}.${quote(ORIGIN)} (singleton, copied_from, copied_at) VALUES (true, $1, now())`,
        ["DATABASE_URL"],
      );
      await account.query("COMMIT");
      console.log(
        `copied ${snapshot.data.length} tables, ${total} rows and ${snapshot.sequences.length} sequences; ` +
          "every table read back equal to the old database",
      );
    } catch (error) {
      await account.query("ROLLBACK").catch(() => {});
      throw error;
    }
  } finally {
    await legacy.end().catch(() => {});
    await account.end().catch(() => {});
  }
}

run().catch((error) => {
  console.error(`copy-account-database: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
