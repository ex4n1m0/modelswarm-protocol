// Pg-backed invitation-code store parity (migration 0020, ADR-053) and the
// atomic account writes the security review of 2026-12-28 asked for: the
// seat-limited create (one transaction with an advisory lock), the
// hash-and-kill-sessions password set (one statement), the per-owner
// invite fill (a transaction), and the claim/release rules — against a REAL
// Postgres (DATABASE_URL; skipped otherwise).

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

/** A per-run code generator: ten capitals/digits like the real ones, unique
 *  to this run. */
function codeGen(prefix = "T") {
  const run = randomBytes(4).toString("hex").toUpperCase();
  let n = 0;
  return () => `${prefix}${run}${String(++n).padStart(3, "0")}`;
}

describe.skipIf(!dbUrl)("Pg account invites and atomic account writes (migration 0020)", () => {
  let store: PgStore;
  let nowMs: number;

  beforeAll(() => {
    execSync("npm run db:migrate", { env: databaseEnv(dbUrl), stdio: "pipe" });
    nowMs = 1_800_000_000_000;
    store = new PgStore(dbUrl!, () => nowMs);
  }, 60_000);

  it("fillAccountInvites gives one account its codes up to `want`, adds nothing more on a second call, and lists oldest first", async () => {
    const owner = accountUser();
    const other = accountUser();
    await store.createAccountUser(owner);
    await store.createAccountUser(other);
    const gen = codeGen();
    expect(await store.fillAccountInvites(owner.userId, 3, nowMs, gen)).toBe(3);
    // Again: already three — nothing more, whatever the generator would give.
    expect(await store.fillAccountInvites(owner.userId, 3, nowMs + 1000, gen)).toBe(0);
    await store.fillAccountInvites(other.userId, 1, nowMs, codeGen("U"));

    const list = await store.listAccountInvites(owner.userId);
    expect(list.map((i) => i.code)).toHaveLength(3);
    expect([...list.map((i) => i.code)].sort()).toEqual(list.map((i) => i.code)); // oldest first (same instant, code asc)
    for (const inv of list) {
      expect(inv.ownerUserId).toBe(owner.userId);
      expect(inv.usedAt).toBeNull();
      expect(inv.usedByUserId).toBeNull();
    }
    expect(await store.listAccountInvites(other.userId)).toHaveLength(1);
  });

  it("a code already in the table is skipped and another drawn — the owner still gets the full count", async () => {
    const a = accountUser();
    const b = accountUser();
    await store.createAccountUser(a);
    await store.createAccountUser(b);
    const genA = codeGen("V");
    await store.fillAccountInvites(a.userId, 1, nowMs, genA);
    const taken = (await store.listAccountInvites(a.userId))[0]!.code;
    // b's generator yields a's code first, then fresh ones.
    const genB1 = codeGen("W");
    const fresh = genB1();
    const seq = [taken, fresh];
    expect(await store.fillAccountInvites(b.userId, 1, nowMs, () => seq.shift() ?? fresh)).toBe(1);
    const bList = await store.listAccountInvites(b.userId);
    expect(bList.map((i) => i.code)).toEqual([fresh]);
  });

  it("getAccountInvite reads a code by its stored form; an unknown one is null", async () => {
    const owner = accountUser();
    await store.createAccountUser(owner);
    const gen = codeGen("G");
    await store.fillAccountInvites(owner.userId, 1, nowMs, gen);
    const c = (await store.listAccountInvites(owner.userId))[0]!.code;
    const got = await store.getAccountInvite(c);
    expect(got).toEqual({ code: c, ownerUserId: owner.userId, createdAt: nowMs, usedAt: null, usedByUserId: null });
    expect(await store.getAccountInvite("ZZZZZZZZZZ")).toBeNull();
  });

  it("useAccountInvite claims a code once — the update is the claim; release undoes it only for the holder", async () => {
    const owner = accountUser();
    const taker = accountUser();
    await store.createAccountUser(owner);
    await store.createAccountUser(taker);
    await store.fillAccountInvites(owner.userId, 1, nowMs, codeGen("R"));
    const c = (await store.listAccountInvites(owner.userId))[0]!.code;

    expect(await store.useAccountInvite(c, taker.userId, nowMs + 1000)).toBe(true);
    expect(await store.useAccountInvite(c, taker.userId, nowMs + 2000)).toBe(false);
    expect(await store.useAccountInvite("ZZZZZZZZZZ", taker.userId, nowMs)).toBe(false);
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

  it("createAccountUserWithin: seats_full when the count is at the limit, created below it, name_taken on a duplicate", async () => {
    // The shared test database always holds at least one account: a limit of
    // one is already reached, and a huge limit is never reached.
    expect(await store.createAccountUserWithin(accountUser(), 1)).toBe("seats_full");
    const rec = accountUser();
    const huge = 1_000_000_000;
    expect(await store.createAccountUserWithin(rec, huge)).toBe("created");
    expect(await store.getAccountUserByName(rec.userName)).toMatchObject({ userId: rec.userId });
    expect(await store.createAccountUserWithin({ ...rec, userId: uid() }, huge)).toBe("name_taken");
  });

  it("setAccountUserPassword changes the hash and kills every user session in ONE statement", async () => {
    const user = accountUser();
    await store.createAccountUser(user);
    const t1 = "c".repeat(64);
    const t2 = "d".repeat(64);
    await store.createUserSession({ token: t1, userId: user.userId, createdAt: nowMs, expiresAt: nowMs + 86_400_000 });
    await store.createUserSession({ token: t2, userId: user.userId, createdAt: nowMs, expiresAt: nowMs + 86_400_000 });
    expect(await store.setAccountUserPassword(user.userId, "a-new-hash", nowMs + 10)).toBe(true);
    expect((await store.getAccountUserById(user.userId))?.passwordHash).toBe("a-new-hash");
    expect(await store.getUserSession(t1)).toBeNull();
    expect(await store.getUserSession(t2)).toBeNull();
    // An unknown user: false, nothing touched.
    expect(await store.setAccountUserPassword("no-such-user", "x", nowMs)).toBe(false);
  });
});
