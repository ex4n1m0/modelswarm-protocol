// The machine update rows against a REAL Postgres (DATABASE_URL; skipped
// otherwise) — migration 0017, app repo ADR-026: the version a machine
// names, an order and WHO may make it (decided inside the statement that
// writes), the reports that are kept only for the order they are about and
// while it is open, an order that goes with its machine's binding, and the
// read the directory joins. Mirror of account-store-pg.test.ts — it makes
// fixture rows, so it is never pointed at production.
import { execSync } from "node:child_process";
import { beforeAll, describe, expect, it } from "vitest";
import { PgStore, type AccountUserRecord } from "@/lib/store";
import { randomBytes } from "node:crypto";
import { databaseEnv } from "./database-env";

const dbUrl = process.env.DATABASE_URL;

/** Unique-per-run fixture ids so repeated runs never collide. */
const uid = () => randomBytes(16).toString("hex");
const pgName = (prefix = "pg-") => `${prefix}${uid().slice(0, 32 - prefix.length)}`;

function accountUser(): AccountUserRecord {
  return {
    userId: uid(),
    userName: pgName(),
    passwordHash: `scrypt$65536$8$1$${Buffer.from("salt").toString("base64")}$${Buffer.from("hash").toString("base64")}`,
    displayName: "Pg User",
    createdAt: 1_800_000_000_000,
  };
}

describe.skipIf(!dbUrl)("Pg machine updates", () => {
  let store: PgStore;
  let nowMs: number;

  beforeAll(() => {
    execSync("npm run db:migrate", { env: databaseEnv(dbUrl), stdio: "pipe" });
    nowMs = 1_800_000_000_000;
    store = new PgStore(dbUrl!, () => nowMs);
  }, 60_000);

  /** An installation, known to the tracker, not bound to any account. */
  async function installation(): Promise<string> {
    const installationId = uid();
    await store.upsertInstallation({ installationId, pubKeyB58: `pk${uid()}`.slice(0, 64), createdAt: nowMs });
    return installationId;
  }

  /** An installation bound actively to `userId`. */
  async function boundMachine(userId: string): Promise<string> {
    const installationId = await installation();
    expect(await store.bindMachineToAccount({ userId, installationId, label: null, now: nowMs })).toBe("created");
    return installationId;
  }

  /** One machine's update row, or undefined when it has none. */
  async function rowOf(installationId: string) {
    return (await store.listMachineUpdates([installationId]))[0];
  }

  const noOrder = { orderedAt: null, orderedBy: null, orderedVersion: null, takenAt: null, state: null, note: null, reportedAt: null };

  it("a version is kept from the first heartbeat that names one, and replaced by the next", async () => {
    const user = accountUser();
    await store.createAccountUser(user);
    const machine = await boundMachine(user.userId);
    const silent = await boundMachine(user.userId);

    // No row until something is said for it.
    expect(await rowOf(machine)).toBeUndefined();

    await store.setMachineAppVersion(machine, "0.17.1");
    expect(await rowOf(machine)).toEqual({ installationId: machine, appVersion: "0.17.1", ...noOrder });
    await store.setMachineAppVersion(machine, "0.17.2");
    expect((await rowOf(machine))!.appVersion).toBe("0.17.2");

    // The read returns only the machines that have a row, several at a time.
    expect((await store.listMachineUpdates([machine, silent])).map((r) => r.installationId)).toEqual([machine]);
    expect(await store.listMachineUpdates([])).toEqual([]);
  });

  it("an order may be made only by an active machine of the same account, for another — and a refused one writes nothing", async () => {
    const one = accountUser();
    const two = accountUser();
    await store.createAccountUser(one);
    await store.createAccountUser(two);
    const a = await boundMachine(one.userId);
    const b = await boundMachine(one.userId);
    const c = await boundMachine(two.userId);
    const nobody = await installation();
    const unbound = await installation();

    nowMs += 1000;
    expect(await store.orderMachineUpdate(b, a, "0.17.2", nowMs)).toBe("ordered");
    expect(await rowOf(b)).toMatchObject({ ...noOrder, appVersion: null, orderedAt: nowMs, orderedBy: a, orderedVersion: "0.17.2" });

    // Another account's machine as the target; as the caller; a target that
    // is not bound; a caller that is not bound; and a machine ordering itself.
    nowMs += 1000;
    expect(await store.orderMachineUpdate(c, a, null, nowMs)).toBe("not_allowed");
    expect(await store.orderMachineUpdate(b, c, null, nowMs)).toBe("not_allowed");
    expect(await store.orderMachineUpdate(nobody, a, null, nowMs)).toBe("not_allowed");
    expect(await store.orderMachineUpdate(b, unbound, null, nowMs)).toBe("not_allowed");
    expect(await store.orderMachineUpdate(a, a, null, nowMs)).toBe("not_allowed");

    // Nothing was written for any of them, and b's order is the first one still.
    expect(await store.listMachineUpdates([a, c, nobody, unbound])).toEqual([]);
    expect((await rowOf(b))!.orderedAt).toBe(nowMs - 1000);
    expect((await rowOf(b))!.orderedBy).toBe(a);

    // An order without a version is kept as one: null, not the empty string.
    nowMs += 1000;
    const d = await boundMachine(one.userId);
    expect(await store.orderMachineUpdate(a, d, null, nowMs)).toBe("ordered");
    expect(await rowOf(a)).toMatchObject({ orderedBy: d, orderedVersion: null, orderedAt: nowMs });
  });

  it("an order made again inside the minute is refused and writes nothing; from the minute on it is made", async () => {
    const user = accountUser();
    await store.createAccountUser(user);
    const a = await boundMachine(user.userId);
    const b = await boundMachine(user.userId);
    const c = await boundMachine(user.userId);

    nowMs += 1000;
    const firstAt = nowMs;
    expect(await store.orderMachineUpdate(b, a, "0.17.2", nowMs)).toBe("ordered");

    // Fifty-nine seconds on: refused, and nothing moved.
    nowMs += 59_000;
    expect(await store.orderMachineUpdate(b, a, "0.17.3", nowMs)).toBe("too_soon");
    expect(await rowOf(b)).toMatchObject({ orderedAt: firstAt, orderedVersion: "0.17.2" });
    // Another machine is not held back by it.
    expect(await store.orderMachineUpdate(c, a, null, nowMs)).toBe("ordered");

    // Sixty seconds after the first, to the millisecond: made again.
    nowMs += 1000;
    expect(await store.orderMachineUpdate(b, a, "0.17.3", nowMs)).toBe("ordered");
    expect(await rowOf(b)).toMatchObject({ orderedAt: firstAt + 60_000, orderedVersion: "0.17.3" });

    // A caller who may not order for a machine gets "not allowed", never the
    // cooldown — the cooldown is read with the same authorization as the write.
    nowMs += 1000;
    const other = accountUser();
    await store.createAccountUser(other);
    const x = await boundMachine(other.userId);
    expect(await store.orderMachineUpdate(b, x, null, nowMs)).toBe("not_allowed");
    expect(await store.orderMachineUpdate(b, b, null, nowMs)).toBe("not_allowed");
  });

  it("a machine's reports are kept only for the order they are about, and while it is open or the report repeats the kept one; taken is stamped once", async () => {
    const user = accountUser();
    await store.createAccountUser(user);
    const a = await boundMachine(user.userId);
    const b = await boundMachine(user.userId);

    // A machine that updated by its own person's presses: its word makes no order.
    nowMs += 1000;
    await store.setMachineAppVersion(b, "0.17.2");
    expect(await store.reportMachineUpdate(b, { state: "done", note: "0.17.2", orderMs: null }, nowMs)).toBe(false);
    expect(await rowOf(b)).toMatchObject({ appVersion: "0.17.2", orderedAt: null, state: null, note: null });

    // With no row at all either.
    expect(await store.reportMachineUpdate(a, { state: "taken", note: null, orderMs: null }, nowMs)).toBe(false);
    expect(await rowOf(a)).toBeUndefined();

    nowMs += 1000;
    const orderedAt = nowMs;
    expect(await store.orderMachineUpdate(b, a, "0.17.2", nowMs)).toBe("ordered");
    nowMs += 30_000;
    expect(await store.reportMachineUpdate(b, { state: "taken", note: null, orderMs: null }, nowMs)).toBe(true);
    expect(await rowOf(b)).toMatchObject({ orderedAt, takenAt: nowMs, state: "taken", note: null, reportedAt: nowMs });
    // The same word, naming its order: heard again.
    nowMs += 1000;
    expect(await store.reportMachineUpdate(b, { state: "taken", note: null, orderMs: orderedAt }, nowMs)).toBe(true);
    // A word about another moment (an order made again since): not laid on this one.
    expect(await store.reportMachineUpdate(b, { state: "failed", note: "about another", orderMs: orderedAt + 1 }, nowMs)).toBe(false);
    expect((await rowOf(b))!.state).toBe("taken");

    // Later words move the state and the time, never the moment it was taken.
    const takenAt = orderedAt + 30_000;
    nowMs += 5000;
    expect(await store.reportMachineUpdate(b, { state: "downloading", note: "0.17.2", orderMs: orderedAt }, nowMs)).toBe(true);
    expect(await rowOf(b)).toMatchObject({ takenAt, state: "downloading", note: "0.17.2", reportedAt: nowMs });
    nowMs += 5000;
    expect(await store.reportMachineUpdate(b, { state: "failed", note: "the download did not complete", orderMs: orderedAt }, nowMs)).toBe(true);
    const answeredAt = nowMs;
    expect(await rowOf(b)).toMatchObject({ takenAt, state: "failed", note: "the download did not complete", reportedAt: answeredAt });

    // Answered: only the very same report is heard again (one sent twice). Another word — or the
    // same one with another note, as the update a person starts by hand days later would say —
    // changes nothing; the version is kept whatever became of the word.
    nowMs += 3 * 60 * 60 * 1000;
    await store.setMachineAppVersion(b, "0.18.0");
    expect(await store.reportMachineUpdate(b, { state: "done", note: "0.18.0", orderMs: null }, nowMs)).toBe(false);
    expect(await store.reportMachineUpdate(b, { state: "failed", note: "another reason", orderMs: orderedAt }, nowMs)).toBe(false);
    expect(await rowOf(b)).toMatchObject({ appVersion: "0.18.0", state: "failed", note: "the download did not complete", reportedAt: answeredAt });
    nowMs += 1000;
    expect(await store.reportMachineUpdate(b, { state: "failed", note: "the download did not complete", orderMs: null }, nowMs)).toBe(true);
    expect(await rowOf(b)).toMatchObject({ state: "failed", note: "the download did not complete", reportedAt: nowMs });

    // Ordered again (the last one is hours old): every field of the order starts over, and it waits.
    nowMs += 1000;
    expect(await store.orderMachineUpdate(b, a, null, nowMs)).toBe("ordered");
    expect(await rowOf(b)).toEqual({ ...noOrder, installationId: b, appVersion: "0.18.0", orderedAt: nowMs, orderedBy: a, orderedVersion: null });
  });

  it("an order goes with its machine's binding: revoked, every device ended, or bound anew — and its version stays", async () => {
    const user = accountUser();
    await store.createAccountUser(user);
    const a = await boundMachine(user.userId);
    const b = await boundMachine(user.userId);
    const c = await boundMachine(user.userId);
    const d = await boundMachine(user.userId);
    nowMs += 1000;
    await store.setMachineAppVersion(b, "0.17.1");
    for (const target of [b, c, d]) {
      expect(await store.orderMachineUpdate(target, a, "0.17.2", nowMs)).toBe("ordered");
      expect(await store.reportMachineUpdate(target, { state: "taken", note: null, orderMs: nowMs }, nowMs)).toBe(true);
    }

    // Revoked from the dashboard (the sign-out route's path too).
    expect(await store.revokeAccountMachine(user.userId, b)).toBe(true);
    expect(await rowOf(b)).toMatchObject({ ...noOrder, appVersion: "0.17.1" });

    // Every device of the account ended (a password reset).
    expect(await store.endAccountDevices(user.userId, nowMs)).toContain(c);
    expect(await rowOf(c)).toMatchObject(noOrder);

    // The binding made anew (the machine signs in again): not the new binding's order.
    expect(await store.bindMachineToAccount({ userId: user.userId, installationId: d, label: "D", now: nowMs })).toBe("created");
    expect(await rowOf(d)).toMatchObject(noOrder);

    // A machine that was never ordered has nothing to clear, and no row is made for it.
    expect(await store.revokeAccountMachine(user.userId, a)).toBe(true);
    expect(await rowOf(a)).toBeUndefined();
  });

  it("the note's column refuses more than 200 characters — the route's schema is the first line, this is the second", async () => {
    const user = accountUser();
    await store.createAccountUser(user);
    const a = await boundMachine(user.userId);
    const b = await boundMachine(user.userId);
    nowMs += 1000;
    expect(await store.orderMachineUpdate(b, a, null, nowMs)).toBe("ordered");
    await expect(store.reportMachineUpdate(b, { state: "failed", note: "x".repeat(201), orderMs: null }, nowMs)).rejects.toThrow();
  });
});
