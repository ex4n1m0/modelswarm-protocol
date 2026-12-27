// A1 (no-DB path), A2 (forbidden column names + no unbounded text), A3
// (timestamptz everywhere) — asserted by parsing migrations/0001_init.sql.

import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { databaseEnv } from "./database-env";

const here = dirname(fileURLToPath(import.meta.url));
// Every migration is parsed (A2/A3 must hold across the whole schema as it
// evolves, not just the initial file — 0005 added the suspension columns).
const migrationsDir = join(here, "..", "migrations");
const ddlFiles = readdirSync(migrationsDir)
  .filter((f) => f.endsWith(".sql"))
  .sort();
const ddlPath = join(migrationsDir, "0001_init.sql");

interface Column {
  table: string;
  name: string;
  type: string;
}

function parseColumns(sql: string): Column[] {
  const columns: Column[] = [];
  let table: string | null = null;
  let depth = 0;
  for (const rawLine of sql.split(/\r?\n/)) {
    const line = rawLine.replace(/--.*$/, "").trim();
    if (line.length === 0) continue;
    // ALTER COLUMN overrides (since 0006): the rules govern the CUMULATIVE
    // schema — a later TYPE change wins over the CREATE's original type.
    const alterMatch =
      /^ALTER\s+TABLE\s+([a-z_]+)\s+ALTER\s+COLUMN\s+([a-z_][a-z0-9_]*)\s+TYPE\s+([a-z_]+(?:\s*\([^)]*\))?)/i.exec(
        line,
      );
    if (alterMatch) {
      const target = columns.find(
        (c) => c.table === alterMatch[1] && c.name === alterMatch[2]!.toLowerCase(),
      );
      if (target) target.type = alterMatch[3]!.replace(/\s+/g, "");
      continue;
    }
    // Any other ALTER (constraint swaps, index drops) shapes no column.
    if (/^ALTER\b/i.test(line)) continue;
    const createMatch = /^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-z_]+)/i.exec(line);
    if (createMatch) {
      table = createMatch[1]!;
      depth = 1; // the "(" is on the same line in our DDL
      continue;
    }
    if (table && depth === 1) {
      if (/^\);/.test(line)) {
        table = null;
        continue;
      }
      // column definitions start with an identifier + type; skip constraints
      const colMatch = /^([a-z_][a-z0-9_]*)\s+([a-z_]+(?:\s*\([^)]*\))?)/i.exec(line);
      if (colMatch && !/^(PRIMARY|UNIQUE|CHECK|CONSTRAINT|FOREIGN|EXCLUDE)$/i.test(colMatch[1]!)) {
        columns.push({ table: table!, name: colMatch[1]!.toLowerCase(), type: colMatch[2]!.replace(/\s+/g, "") });
      }
    }
  }
  return columns;
}

/** Columns a later migration ADDs to an existing table (0005, 0009–0018):
 *  `ALTER TABLE t` on its own line with `ADD COLUMN name type` lines under
 *  it, or the whole statement on one line. parseColumns reads CREATE TABLE
 *  bodies and TYPE changes only — it passes over every ALTER — so without
 *  this the rules below would never see an added column. */
function parseAddedColumns(sql: string): Column[] {
  const columns: Column[] = [];
  const type = (text: string) => text.replace(/\s+/g, "");
  let table: string | null = null;
  for (const rawLine of sql.split(/\r?\n/)) {
    const line = rawLine.replace(/--.*$/, "").trim();
    if (line.length === 0) continue;
    const added = /^ADD\s+COLUMN\s+([a-z_][a-z0-9_]*)\s+([a-z_]+(?:\s*\([^)]*\))?)/i.exec(line);
    if (added && table !== null) {
      columns.push({ table, name: added[1]!.toLowerCase(), type: type(added[2]!) });
      continue;
    }
    const single =
      /^ALTER\s+TABLE\s+([a-z_]+)\s+ADD\s+COLUMN\s+([a-z_][a-z0-9_]*)\s+([a-z_]+(?:\s*\([^)]*\))?)/i.exec(
        line,
      );
    if (single) {
      columns.push({ table: single[1]!.toLowerCase(), name: single[2]!.toLowerCase(), type: type(single[3]!) });
      continue;
    }
    // Anything else ends a statement that was adding columns — and a line
    // that is only `ALTER TABLE t` opens the next one.
    table = /^ALTER\s+TABLE\s+([a-z_]+)$/i.exec(line)?.[1]?.toLowerCase() ?? null;
  }
  return columns;
}

// Parsed as ONE corpus so later migrations' ALTER COLUMN overrides apply
// to earlier files' CREATEs (the cumulative schema is what the rules govern).
const ddlCorpus = ddlFiles.map((f) => readFileSync(join(migrationsDir, f), "utf8")).join("\n");
const columns = parseColumns(ddlCorpus);
const addedColumns = parseAddedColumns(ddlCorpus);
// Every column of the cumulative schema: the CREATEs, the TYPE changes and
// the ADDs alike — A2/A3 govern all three.
const governed = [...columns, ...addedColumns];

const FORBIDDEN_NAMES = [
  "prompt",
  "completion",
  "messages",
  "conversation",
  "content",
  "history",
  "hf_token",
  "access_token",
  "api_key",
  "secret",
] as const;

describe("A2 structural privacy assertions over the DDL", () => {
  it("parses the DDL with a sane column count", () => {
    expect(columns.length).toBeGreaterThan(60);
    const tables = new Set(columns.map((c) => c.table));
    for (const required of [
      "users",
      "installations",
      "peer_keys",
      "model_profiles",
      "license_acceptances",
      "peer_leases",
      "peer_observations",
      "hosting_challenges",
      "capability_tokens",
      "job_receipts",
      "blocked_peers",
      "release_channels",
      "nonces",
      "rate_counters",
      "rendezvous",
      "session_authorizations",
    ]) {
      expect(tables.has(required), `missing table ${required}`).toBe(true);
    }
  });

  it("no column name anywhere contains a forbidden token", () => {
    const offenders = governed.filter((c) =>
      FORBIDDEN_NAMES.some((bad) => c.name.includes(bad)),
    );
    expect(offenders.map((c) => `${c.table}.${c.name}`)).toEqual([]);
  });

  it("no unbounded text columns (text without length) exist", () => {
    // The tracker DDL uses varchar(n) for every string column and jsonb only
    // for protocol-defined structured metadata (manifests, profiles lists,
    // notices, rosters). No plain `text` column is allowed.
    const offenders = governed.filter((c) => /^text$/i.test(c.type));
    expect(offenders.map((c) => `${c.table}.${c.name}:${c.type}`)).toEqual([]);
  });

  it("jsonb columns are the enumerated structured-metadata set only", () => {
    const jsonb = governed.filter((c) => c.type.startsWith("jsonb"));
    const allowed = new Set([
      "model_profiles.manifest",
      "model_profiles.provenance",
      "peer_leases.profiles",
      "peer_leases.addresses",
      "peer_notices.notice",
      "session_authorizations.peer_ids",
    ]);
    const unexpected = jsonb.filter((c) => !allowed.has(`${c.table}.${c.name}`));
    expect(unexpected.map((c) => `${c.table}.${c.name}`)).toEqual([]);
  });

  it("sees the columns later migrations added — parseColumns passes over every ALTER", () => {
    // Without these the rules above would hold over the 0001 tables alone.
    // (Nineteen so far: one in 0005, one in 0009, four in 0010, one in 0011,
    // one in 0013, two in 0014, two in 0015 and seven in 0018.)
    expect(addedColumns.length).toBeGreaterThanOrEqual(19);
    expect(addedColumns).toEqual(
      expect.arrayContaining([
        { table: "hosting_challenges", name: "failure_class", type: "varchar(16)" },
        { table: "account_machines", name: "last_seen_at", type: "timestamptz" },
        { table: "device_codes", name: "claimed_by_user", type: "varchar(64)" },
        { table: "account_machines", name: "room_moves", type: "integer" },
        { table: "account_machines", name: "chat_peer_proof", type: "varchar(88)" },
      ]),
    );
  });
});

describe("A3 timestamps are timestamptz UTC", () => {
  it("every *_at column is timestamptz", () => {
    const at = governed.filter((c) => c.name.endsWith("_at"));
    expect(at.length).toBeGreaterThan(10);
    const offenders = at.filter((c) => c.type.toLowerCase() !== "timestamptz");
    expect(offenders.map((c) => `${c.table}.${c.name}:${c.type}`)).toEqual([]);
  });

  it("no timestamp column escapes the *_at naming convention", () => {
    const offenders = governed.filter(
      (c) => c.type.toLowerCase() === "timestamptz" && !c.name.endsWith("_at"),
    );
    expect(offenders.map((c) => `${c.table}.${c.name}`)).toEqual([]);
  });
});

describe("0018: a browser's chat identity lives on the website session", () => {
  const ddl = readFileSync(join(migrationsDir, "0018_browser_identity.sql"), "utf8");
  const rollback = readFileSync(join(migrationsDir, "..", "migrations-rollback", "rollback-0018.sql"), "utf8");
  // The statements alone, without their comments.
  const statementsOf = (sql: string) =>
    sql
      .replace(/--[^\n]*/g, "")
      .split(";")
      .map((statement) => statement.trim())
      .filter((statement) => statement.length > 0);
  /** A statement with its line breaks and runs of spaces made one space. */
  const oneLine = (statement: string) => statement.replace(/\s+/g, " ").trim();
  const INDEX_NAME = "user_sessions_chat_peer_id_uq";

  const identityColumns: Column[] = [
    { table: "user_sessions", name: "chat_peer_id", type: "varchar(52)" },
    { table: "user_sessions", name: "chat_public_key_b64", type: "varchar(256)" },
    { table: "user_sessions", name: "chat_name", type: "varchar(32)" },
    { table: "user_sessions", name: "chat_room_id", type: "varchar(32)" },
    { table: "user_sessions", name: "chat_proof_at", type: "timestamptz" },
    { table: "user_sessions", name: "chat_proof_sig_b64", type: "varchar(88)" },
    { table: "user_sessions", name: "chat_seen_at", type: "timestamptz" },
  ];

  it("adds exactly those seven columns, and user_sessions is 0008's table plus them", () => {
    // The index at the end of the file shapes no column in the parsers'
    // eyes: A2 and A3 are about columns, and these are still exactly all.
    expect(parseAddedColumns(ddl)).toEqual(identityColumns);
    expect(governed.filter((c) => c.table === "user_sessions")).toEqual([
      { table: "user_sessions", name: "token", type: "varchar(128)" },
      { table: "user_sessions", name: "user_id", type: "varchar(64)" },
      { table: "user_sessions", name: "created_at", type: "timestamptz" },
      { table: "user_sessions", name: "expires_at", type: "timestamptz" },
      ...identityColumns,
    ]);
  });

  it("every one of them is nullable: a session without a browser identity has none of them", () => {
    const definitions = ddl.split(/\r?\n/).filter((line) => /^\s*ADD\s+COLUMN/i.test(line));
    expect(definitions).toHaveLength(7);
    for (const definition of definitions) {
      expect(definition).not.toMatch(/NOT\s+NULL/i);
      expect(definition).not.toMatch(/DEFAULT/i);
    }
  });

  it("is that one ALTER and one partial unique index — no other table, no constraint on a column, nothing else", () => {
    const statements = statementsOf(ddl).map(oneLine);
    expect(statements).toHaveLength(2);
    expect(statements[0]).toMatch(/^ALTER\s+TABLE\s+user_sessions\s+ADD\s+COLUMN\s+chat_peer_id\b/i);
    expect(statements[0]).not.toMatch(/\b(UNIQUE|CHECK|REFERENCES|PRIMARY)\b/i);
    // "One website session per chat identity" is the database's rule too
    // (security review F3): a UNIQUE index on the peer id, and PARTIAL — the
    // column is nullable, and a session without an identity is no duplicate
    // of another. Word for word.
    expect(statements[1]).toBe(
      `CREATE UNIQUE INDEX ${INDEX_NAME} ON user_sessions (chat_peer_id) WHERE chat_peer_id IS NOT NULL`,
    );
  });

  it("its rollback drops that index by name, first — and exactly those seven columns", () => {
    const statements = statementsOf(rollback).map(oneLine);
    expect(statements).toHaveLength(2);
    // First, and by name: dropping the column alone would take the index
    // away unnamed.
    expect(statements[0]).toBe(`DROP INDEX IF EXISTS ${INDEX_NAME}`);
    expect(ddl).toContain(`CREATE UNIQUE INDEX ${INDEX_NAME}`);
    expect(statements[1]).toMatch(/^ALTER\s+TABLE\s+user_sessions\s+DROP\s+COLUMN\b/i);
    const dropped = [...statements[1]!.matchAll(/DROP\s+COLUMN\s+(?:IF\s+EXISTS\s+)?([a-z_][a-z0-9_]*)/gi)].map(
      (m) => m[1]!.toLowerCase(),
    );
    expect(dropped).toEqual(identityColumns.map((c) => c.name));
  });
});

describe("A1 migration runner (no DATABASE_URL path)", () => {
  it("skips cleanly and exits 0 without DATABASE_URL", () => {
    const out = execFileSync("node", [join(here, "..", "scripts", "migrate.mjs")], {
      env: databaseEnv(""),
      encoding: "utf8",
    });
    expect(out.trim()).toBe("skipped (no DATABASE_URL)");
  });
});
