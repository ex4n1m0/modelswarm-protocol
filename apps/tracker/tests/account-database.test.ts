// Which database the account server uses, and how it is reached
// (lib/account-database.mjs) — and that the migration runner follows the
// same setting. No database needed here; the copy between two real ones is
// tests/copy-account-database-pg.test.ts.
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { accountDatabaseClientOptions } from "../lib/account-database.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const migrate = join(here, "..", "scripts", "migrate.mjs");

const CERTIFICATE = "-----BEGIN CERTIFICATE-----\nMIIBozCCAUmgAwIBAgIUaGVsbG8=\n-----END CERTIFICATE-----\n";
const base64 = (text: string) => Buffer.from(text, "utf8").toString("base64");
const ADDRESS = "postgres://deeparzak:secret@db.example.test:5432/deeparzak";
const PINNED = { ACCOUNT_DATABASE_URL: ADDRESS, ACCOUNT_DATABASE_CA_B64: base64(CERTIFICATE) };

describe("which database the account server uses", () => {
  it("is none when no name is given", () => {
    expect(accountDatabaseClientOptions({})).toBeNull();
    expect(accountDatabaseClientOptions({ DATABASE_URL: "" })).toBeNull();
  });

  it("is DATABASE_URL, as before, when nothing else is named", () => {
    expect(accountDatabaseClientOptions({ DATABASE_URL: "postgres://old/one" })).toEqual({
      connectionString: "postgres://old/one",
    });
  });

  it("is ACCOUNT_DATABASE_URL whenever it is set, and the old name loses", () => {
    expect(
      accountDatabaseClientOptions({ DATABASE_URL: "postgres://old/one", ACCOUNT_DATABASE_URL: "postgres://new/one" }),
    ).toEqual({ connectionString: "postgres://new/one" });
  });

  it("carries a certificate to check the server against, when one is given", () => {
    expect(accountDatabaseClientOptions(PINNED)).toEqual({
      connectionString: ADDRESS,
      ssl: { ca: CERTIFICATE, rejectUnauthorized: true },
    });
  });

  it("refuses a certificate variable that does not hold one", () => {
    expect(() => accountDatabaseClientOptions({ ...PINNED, ACCOUNT_DATABASE_CA_B64: base64("hello") })).toThrow(
      /ACCOUNT_DATABASE_CA_B64 does not hold a certificate/,
    );
  });

  it("takes the certificate with the line breaks a panel may add", () => {
    const whole = base64(CERTIFICATE);
    const wrapped = `${whole.slice(0, 24)}\r\n${whole.slice(24)}\n`;
    expect(
      accountDatabaseClientOptions({ ACCOUNT_DATABASE_URL: "postgres://db/one", ACCOUNT_DATABASE_CA_B64: wrapped })?.ssl
        ?.ca,
    ).toBe(CERTIFICATE);
  });
});

describe("the certificate is checked, or nothing is talked to", () => {
  it("is why: node-postgres lets TLS parameters in the address replace the certificate given", () => {
    const pinned = { ssl: { ca: CERTIFICATE, rejectUnauthorized: true } };
    // No client here connects; this is only what a client WOULD use.
    const effective = (query: string) => new pg.Client({ connectionString: `${ADDRESS}${query}`, ...pinned }).ssl;
    expect(effective("")).toEqual({ ca: CERTIFICATE, rejectUnauthorized: true });
    expect(effective("?sslmode=no-verify")).toEqual({ rejectUnauthorized: false });
    expect(effective("?sslmode=verify-full")).toEqual({});
    expect(effective("?sslmode=disable")).toBe(false);
  });

  it.each([
    "sslmode=require",
    "sslmode=no-verify",
    "sslmode=verify-full",
    "ssl=true",
    "sslrootcert=%2Fetc%2Fssl%2Fcerts.pem",
    "uselibpqcompat=true",
  ])("refuses, with a certificate pinned, an address that carries %s", (parameter) => {
    const name = parameter.split("=")[0];
    expect(() => accountDatabaseClientOptions({ ...PINNED, ACCOUNT_DATABASE_URL: `${ADDRESS}?${parameter}` })).toThrow(
      new RegExp(`ACCOUNT_DATABASE_URL carries ${name}: .*replace the certificate`),
    );
  });

  it("refuses an address that is not a URL next to a pinned certificate", () => {
    expect(() =>
      accountDatabaseClientOptions({
        ...PINNED,
        ACCOUNT_DATABASE_URL: "host=db.example.test dbname=deeparzak sslmode=require",
      }),
    ).toThrow(/ACCOUNT_DATABASE_URL is not a URL/);
  });

  it.each(["production", "preview", "development"])(
    "refuses, on the hosting platform (%s), a database on another machine and no certificate",
    (VERCEL_ENV) => {
      expect(() => accountDatabaseClientOptions({ VERCEL_ENV, ACCOUNT_DATABASE_URL: ADDRESS })).toThrow(
        /ACCOUNT_DATABASE_URL names a database on another machine and ACCOUNT_DATABASE_CA_B64 is not set/,
      );
    },
  );

  it("so a deployment that lost ACCOUNT_DATABASE_URL fails, instead of quietly serving the old database", () => {
    expect(() =>
      accountDatabaseClientOptions({
        VERCEL_ENV: "production",
        DATABASE_URL: "postgres://deeparzak:secret@ep-old-pooler.eu.neon.tech/deeparzak?sslmode=require",
      }),
    ).toThrow(/DATABASE_URL names a database on another machine/);
  });

  it("still takes a database on this machine without a certificate, there too", () => {
    for (const host of ["127.0.0.1", "localhost", "[::1]", "127.12.3.4"]) {
      expect(
        accountDatabaseClientOptions({
          VERCEL_ENV: "production",
          ACCOUNT_DATABASE_URL: `postgres://postgres@${host}:5432/test`,
        }),
      ).toEqual({ connectionString: `postgres://postgres@${host}:5432/test` });
    }
  });

  it("does not take an address that only LOOKS like this machine: node-postgres connects to a `host` parameter", () => {
    expect(() =>
      accountDatabaseClientOptions({
        VERCEL_ENV: "production",
        ACCOUNT_DATABASE_URL: "postgres://postgres@127.0.0.1:5432/test?host=elsewhere.example",
      }),
    ).toThrow(/ACCOUNT_DATABASE_URL names a database on another machine/);
  });

  it("takes a remote database without a certificate off the platform, as before", () => {
    expect(accountDatabaseClientOptions({ DATABASE_URL: "postgres://db.example.test/one" })).toEqual({
      connectionString: "postgres://db.example.test/one",
    });
  });

  it("refuses, in production, to run with no database at all", () => {
    expect(() => accountDatabaseClientOptions({ VERCEL_ENV: "production" })).toThrow(
      /no account database is named in production/,
    );
    // A preview has no secrets and runs on the in-memory store, as it always did.
    expect(accountDatabaseClientOptions({ VERCEL_ENV: "preview" })).toBeNull();
  });
});

describe("the migration runner names the database the same way", () => {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("ACCOUNT_")) delete env[key];
  }

  it(
    "is still skipped without one",
    () => {
      const run = spawnSync(process.execPath, [migrate], { encoding: "utf8", timeout: 30_000, env: { ...env, DATABASE_URL: "" } });
      expect(run.status).toBe(0);
      expect(run.stdout.trim()).toBe("skipped (no DATABASE_URL)");
    },
    30_000,
  );

  it(
    "tries ACCOUNT_DATABASE_URL where there is no DATABASE_URL",
    () => {
      // An address nothing listens on: the runner must TRY it — and fail,
      // saying why — instead of skipping as if there were no database.
      const run = spawnSync(process.execPath, [migrate], {
        encoding: "utf8",
        timeout: 30_000,
        env: { ...env, DATABASE_URL: "", ACCOUNT_DATABASE_URL: "postgres://nobody@127.0.0.1:1/none" },
      });
      expect(run.status).toBe(1);
      expect(run.stdout).not.toMatch(/skipped/);
      expect(run.stderr).toMatch(/ECONNREFUSED 127\.0\.0\.1:1/);
    },
    30_000,
  );

  it(
    "fails a production build that names no database, instead of migrating nothing",
    () => {
      const run = spawnSync(process.execPath, [migrate], {
        encoding: "utf8",
        timeout: 30_000,
        env: { ...env, DATABASE_URL: "", VERCEL_ENV: "production" },
      });
      expect(run.status).toBe(1);
      expect(run.stderr).toMatch(/no account database is named in production/);
    },
    30_000,
  );
});
