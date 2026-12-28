// Pg-backed invitation-code store parity (migration 0020, ADR-053): the
// same rules the MemoryStore suite asserts — insert ignoring a repeated
// code, the account's own list oldest first, one atomic claim per code, a
// release only by the holder that took it — against a REAL Postgres
// (DATABASE_URL; skipped otherwise).

import { execSync } from "node:child_process";
import { beforeAll, describe, expect, it } from "vitest";
import { PgStore, type AccountUserRecord } from "@/lib/store";
import { randomBytes } from "node:crypto";
import { databaseEnv } from "./database-env";

const dbUrl = process.env.DATABASE_URL;
const uid = () => randomBytes(16).toString("hex");
const pgName = (prefix = "pg-") => `${prefix}${uid().slice(0, 32 - prefix.length)}`;

function accountUser(overrides: Partial<AccountUserRecord> = {}): AccountUserRecord {
  const id = uid();
  return {
    userId: id,
    userName: pgName(),
    passwordHash: `scrypt$65536$8$1$${Buffer.from("salt").toString("base64")}$${Buffer.from("hash").toString("base64")}`,
    displayName: "Pg User",
    createdAt: 1_800_000_000_000,
    ...overrides,
  };
}

/** A per-run code: the stored form is ten capitals/digits; tests here use
 *  any unique string up to 32 characters. */
const code = () => `T${randomBytes(8).toString("hex").toUpperCase()}`;

describe.skipIf(!dbUrl)("Pg account invites (migration 0020)", () => {
  let store: PgStore;
  let nowMs: number;

  beforeAll(() => {
    execSync("npm run db:migrate", { env: databaseEnv(dbUrl), stdio: "pipe" });
    nowMs = 1_800_000_000_000;
    store = new PgStore(dbUrl!, () => nowMs);
  }, 60_000);

  it("inserts the codes, ignores a code already there, and lists one account's own oldest first", async () => {
    const owner = accountUser();
    const other = accountUser();
    await store.createAccountUser(owner);
    await store.createAccountUser(other);
    const codes = [code(), code(), code()];
    const made = await store.insertAccountInvites(codes.map((c, i) => ({ code: c, ownerUserId: owner.userId, createdAt: nowMs + i })));
    expect(made).toBe(3);
    // Again with one repeat and one new: only the new one lands.
    const fresh = code();
    expect(
      await store.insertAccountInvites([
        { code: codes[0]!, ownerUserId: owner.userId, createdAt: nowMs + 10 },
        { code: fresh, ownerUserId: owner.userId, createdAt: nowMs + 10 },
      ]),
    ).toBe(1);
    await store.insertAccountInvites([{ code: code(), ownerUserId: other.userId, createdAt: nowMs }]);

    const list = await store.listAccountInvites(owner.userId);
    expect(list.map((i) => i.code)).toEqual([codes[0], codes[1], codes[2], fresh]);
    for (const inv of list) {
      expect(inv.ownerUserId).toBe(owner.userId);
      expect(inv.usedAt).toBeNull();
      expect(inv.usedByUserId).toBeNull();
    }
    expect((await store.listAccountInvites(other.userId)).map((i) => i.code)).toHaveLength(1);
  });

  it("getAccountInvite reads a code by its stored form; an unknown one is null", async () => {
    const owner = accountUser();
    await store.createAccountUser(owner);
    const c = code();
    await store.insertAccountInvites([{ code: c, ownerUserId: owner.userId, createdAt: nowMs }]);
    const got = await store.getAccountInvite(c);
    expect(got).toEqual({ code: c, ownerUserId: owner.userId, createdAt: nowMs, usedAt: null, usedByUserId: null });
    expect(await store.getAccountInvite(code())).toBeNull();
  });

  it("useAccountInvite claims a code once — the update is the claim; release undoes it only for the holder", async () => {
    const owner = accountUser();
    const taker = accountUser();
    await store.createAccountUser(owner);
    await store.createAccountUser(taker);
    const c = code();
    await store.insertAccountInvites([{ code: c, ownerUserId: owner.userId, createdAt: nowMs }]);

    expect(await store.useAccountInvite(c, taker.userId, nowMs + 1000)).toBe(true);
    expect(await store.useAccountInvite(c, taker.userId, nowMs + 2000)).toBe(false);
    expect(await store.useAccountInvite(code(), taker.userId, nowMs)).toBe(false);
    const used = await store.getAccountInvite(c);
    expect(used?.usedAt).toBe(nowMs + 1000);
    expect(used?.usedByUserId).toBe(taker.userId);

    // Somebody else's release does nothing; the holder's puts it back.
    await store.releaseAccountInvite(c, "not-the-taker");
    expect((await store.getAccountInvite(c))?.usedByUserId).toBe(taker.userId);
    await store.releaseAccountInvite(c, taker.userId);
    const back = await store.getAccountInvite(c);
    expect(back?.usedAt).toBeNull();
    expect(back?.usedByUserId).toBeNull();
    expect(await store.useAccountInvite(c, taker.userId, nowMs + 3000)).toBe(true);
  });
});
