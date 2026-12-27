// Pg-backed account store parity: the 0008 tables + the same write-time
// prune / exclusivity rules the MemoryStore suite asserts, against a REAL
// Postgres (DATABASE_URL; skipped otherwise). Mirror of pg-enrollment.test.ts.
import { execSync } from "node:child_process";
import { beforeAll, describe, expect, it } from "vitest";
import { PgStore, utcDayKey, type AccountUserRecord } from "@/lib/store";
import { randomBytes } from "node:crypto";
import { databaseEnv } from "./database-env";

const dbUrl = process.env.DATABASE_URL;

/** Unique-per-run fixture ids so repeated runs never collide. */
const uid = () => randomBytes(16).toString("hex");

/** A per-run user name with the `pg-` mark: 3 + 29 = 32 characters, the
 *  most a user name may have. */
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

describe.skipIf(!dbUrl)("Pg account store", () => {
  let store: PgStore;
  let nowMs: number;

  beforeAll(() => {
    // The CI postgres job migrates before tests; local runs may not have.
    execSync("npm run db:migrate", {
      env: databaseEnv(dbUrl),
      stdio: "pipe",
    });
    nowMs = 1_800_000_000_000;
    store = new PgStore(dbUrl!, () => nowMs);
  }, 60_000);

  it("createAccountUser + getByName/ById roundtrip; duplicate user name throws", async () => {
    const user = accountUser({ userName: pgName("dup-") });
    await store.createAccountUser(user);
    expect(await store.getAccountUserByName(user.userName)).toMatchObject({
      userId: user.userId,
      userName: user.userName,
      displayName: user.displayName,
    });
    expect(await store.getAccountUserById(user.userId)).toMatchObject({ userId: user.userId });
    await expect(store.createAccountUser({ ...user, userId: uid() })).rejects.toThrow();
  });

  it("user_sessions prune-on-write keeps one expired tombstone per user", async () => {
    const user = accountUser();
    await store.createAccountUser(user);
    // Real-world past timestamps: the Pg prune compares against DB now().
    const base = Date.now();
    const oldestToken = `pg-old-${uid()}`;
    const olderToken = `pg-mid-${uid()}`;
    const newestToken = `pg-new-${uid()}`;
    const expired = (expiresAt: number, token: string) => ({ userId: user.userId, createdAt: base, expiresAt, token });
    await store.createUserSession(expired(base - 7 * 24 * 3600 * 1000, oldestToken));
    await store.createUserSession(expired(base - 5 * 24 * 3600 * 1000, olderToken));
    await store.createUserSession(expired(base - 3 * 24 * 3600 * 1000, newestToken));
    const live = `pg-live-${uid()}`;
    // This write prunes: both older expired rows go, the newest tombstone stays.
    await store.createUserSession({ userId: user.userId, createdAt: base, expiresAt: base + 30 * 24 * 3600 * 1000, token: live });

    expect(await store.getUserSession(oldestToken)).toBeNull();
    expect(await store.getUserSession(olderToken)).toBeNull();
    expect(await store.getUserSession(newestToken)).not.toBeNull();
    expect(await store.getUserSession(live)).not.toBeNull();
  });

  it("setAccountUserPassword swaps the hash AND kills the user's sessions; unknown user false", async () => {
    const user = accountUser();
    await store.createAccountUser(user);
    const liveToken = `pg-pw-${uid()}`;
    await store.createUserSession({ userId: user.userId, createdAt: nowMs, expiresAt: nowMs + 60_000, token: liveToken });
    expect(await store.setAccountUserPassword(user.userId, "scrypt$1$1$1$QQ$QQ", nowMs)).toBe(true);
    expect((await store.getAccountUserById(user.userId))?.passwordHash).toBe("scrypt$1$1$1$QQ$QQ");
    // A reset must invalidate live cookies too.
    expect(await store.getUserSession(liveToken)).toBeNull();
    expect(await store.setAccountUserPassword(uid(), "scrypt$1$1$1$QQ$QQ", nowMs)).toBe(false);
  });

  it("bindMachineToAccount exclusivity + revoke/rebind + label", async () => {
    const u1 = accountUser();
    const u2 = accountUser();
    await store.createAccountUser(u1);
    await store.createAccountUser(u2);
    // The FK target: account_machines.installation_id references installations.
    const installationId = uid();
    await store.upsertInstallation({ installationId, pubKeyB58: `pk${uid()}`.slice(0, 64), createdAt: nowMs });

    expect(await store.bindMachineToAccount({ userId: u1.userId, installationId, label: "One", now: nowMs })).toBe("created");
    expect(await store.getActiveAccountForInstallation(installationId)).toEqual({ userId: u1.userId });

    // Active under u1: u2 (and u1 after u2 takes over) cannot bind.
    expect(await store.bindMachineToAccount({ userId: u2.userId, installationId, label: "Two", now: nowMs })).toBe("already_bound");

    expect(await store.revokeAccountMachine(u1.userId, installationId)).toBe(true);
    expect(await store.getActiveAccountForInstallation(installationId)).toBeNull();

    expect(await store.bindMachineToAccount({ userId: u2.userId, installationId, label: "Two", now: nowMs })).toBe("created");
    expect(await store.getActiveAccountForInstallation(installationId)).toEqual({ userId: u2.userId });
    // u1's own re-bind is blocked while u2 is active (flipping it back would
    // create two active owners).
    expect(await store.bindMachineToAccount({ userId: u1.userId, installationId, label: "One again", now: nowMs })).toBe("already_bound");

    // The revoked row stays as history; u2's is active.
    const u1List = await store.listAccountMachines(u1.userId);
    expect(u1List).toHaveLength(1);
    expect(u1List[0]).toMatchObject({ installationId, status: "revoked", label: "One" });
    const u2List = await store.listAccountMachines(u2.userId);
    expect(u2List[0]).toMatchObject({ installationId, status: "active", label: "Two" });

    expect(await store.setAccountMachineLabel(u2.userId, installationId, "Renamed")).toBe(true);
    expect((await store.listAccountMachines(u2.userId))[0]?.label).toBe("Renamed");
    expect(await store.setAccountMachineLabel(uid(), installationId, "X")).toBe(false);

    // Machine contact (migrations 0009 + 0011): only the ACTIVE row updates,
    // the same installation's revoked row keeps null, and unknown ids touch
    // nothing (the heartbeat route maps false to 404 unknown_machine). The
    // signaling mapping is present-means-set (null clears), and a NULL label
    // auto-fills from displayName while a named one never does.
    expect(await store.updateMachineContact(installationId, {}, nowMs + 5_000)).toBe(true);
    expect((await store.listAccountMachines(u2.userId))[0]).toMatchObject({ lastSeenAt: nowMs + 5_000 });
    expect((await store.listAccountMachines(u1.userId))[0]).toMatchObject({ status: "revoked", lastSeenAt: null });
    expect(await store.updateMachineContact(uid(), {}, nowMs)).toBe(false);

    // Bind with a null label (claim-handshake binds), then auto-populate.
    const installationB = uid();
    await store.upsertInstallation({ installationId: installationB, pubKeyB58: `pk${uid()}`.slice(0, 64), createdAt: nowMs });
    await store.bindMachineToAccount({ userId: u2.userId, installationId: installationB, label: null, now: nowMs });
    expect((await store.listAccountMachines(u2.userId)).find((m) => m.installationId === installationB)).toMatchObject({
      label: null,
      signalingDeviceId: null,
    });
    await store.updateMachineContact(installationB, { signalingDeviceId: "0123456789abcdef", displayName: "Studio PC" }, nowMs);
    expect((await store.listAccountMachines(u2.userId)).find((m) => m.installationId === installationB)).toMatchObject({
      label: "Studio PC",
      signalingDeviceId: "0123456789abcdef",
    });
    // A named label never gets overwritten by a later displayName.
    await store.updateMachineContact(installationB, { displayName: "Ignore Me" }, nowMs);
    expect((await store.listAccountMachines(u2.userId)).find((m) => m.installationId === installationB)?.label).toBe("Studio PC");
    // The chat identity (migration 0015) on Postgres: said in a heartbeat with its proof, and
    // cleared by one that does not say it.
    const chatPeerId = `12D3KooW${"a".repeat(44)}`;
    const chatPeerProof = `${"A".repeat(86)}==`;
    await store.updateMachineContact(installationB, { chatPeerId, chatPeerProof }, nowMs);
    expect((await store.listAccountMachines(u2.userId)).find((m) => m.installationId === installationB)).toMatchObject({
      chatPeerId,
      chatPeerProof,
    });
    await store.updateMachineContact(installationB, {}, nowMs);
    expect((await store.listAccountMachines(u2.userId)).find((m) => m.installationId === installationB)).toMatchObject({
      chatPeerId: null,
      chatPeerProof: null,
    });
    // Present null clears the signaling mapping (sharing off); absent keeps it.
    await store.updateMachineContact(installationB, { signalingDeviceId: null }, nowMs);
    expect((await store.listAccountMachines(u2.userId)).find((m) => m.installationId === installationB)?.signalingDeviceId).toBeNull();
    await store.updateMachineContact(installationB, { signalingDeviceId: "0123456789abcdef" }, nowMs);
    await store.updateMachineContact(installationB, {}, nowMs);
    expect((await store.listAccountMachines(u2.userId)).find((m) => m.installationId === installationB)?.signalingDeviceId).toBe("0123456789abcdef");

    // deleteUserSession removes the row.
    const token = `pg-del-${uid()}`;
    await store.createUserSession({ userId: u2.userId, createdAt: nowMs, expiresAt: nowMs + 60_000, token });
    await store.deleteUserSession(token);
    expect(await store.getUserSession(token)).toBeNull();
  });

  it("expireInstallationSessions ends an installation's live sessions only while its row is that account's active one, and no other installation's; a null label is NULL (release 0.21.0)", async () => {
    const user = accountUser();
    const rival = accountUser();
    await store.createAccountUser(user);
    await store.createAccountUser(rival);
    // The FK target for sessions and account_machines alike.
    const mine = uid();
    const theirs = uid();
    for (const installationId of [mine, theirs]) {
      await store.upsertInstallation({ installationId, pubKeyB58: `pk${uid()}`.slice(0, 64), createdAt: nowMs });
    }
    const mineOlder = `pg-s1-${uid()}`;
    const mineNewer = `pg-s2-${uid()}`;
    const theirsToken = `pg-s3-${uid()}`;
    const session = (token: string, installationId: string, expiresAt: number) => ({ token, installationId, createdAt: nowMs, expiresAt });
    const live = nowMs + 60_000;
    await store.createSession(session(mineOlder, mine, live));
    await store.createSession(session(theirsToken, theirs, live));
    await store.createSession(session(mineNewer, mine, live));

    // Not this account's active row — the machine is the rival's: nothing ends.
    await store.bindMachineToAccount({ userId: rival.userId, installationId: mine, label: null, now: nowMs });
    await store.expireInstallationSessions(user.userId, mine, nowMs + 1000);
    expect((await store.getSession(mineOlder))!.expiresAt).toBe(live);
    expect((await store.getSession(mineNewer))!.expiresAt).toBe(live);

    // Moved to this account, as a move does (the rival's row revoked): both
    // of its sessions end — aged out to the moment given, each row staying
    // as the census tombstone — and the other installation's does not.
    await store.revokeAccountMachine(rival.userId, mine);
    await store.bindMachineToAccount({ userId: user.userId, installationId: mine, label: "Office", now: nowMs });
    const endedAt = nowMs + 2000;
    await store.expireInstallationSessions(user.userId, mine, endedAt);
    await store.expireInstallationSessions(user.userId, theirs, endedAt);
    expect((await store.getSession(mineOlder))!.expiresAt).toBe(endedAt);
    expect((await store.getSession(mineNewer))!.expiresAt).toBe(endedAt);
    expect(await store.hasLiveSession(mine, endedAt)).toBe(false);
    expect((await store.getSession(theirsToken))!.expiresAt).toBe(live);
    expect(await store.countEnrolledInstallations()).toBeGreaterThanOrEqual(2);

    // Asked again, later: an ended session is not moved, and never revived.
    await store.expireInstallationSessions(user.userId, mine, endedAt + 1000);
    expect((await store.getSession(mineOlder))!.expiresAt).toBe(endedAt);
    expect(await store.extendSession(mineNewer, endedAt + 1000, endedAt + 2000)).toBe(false);

    // A revoked row vouches for nothing: a session the machine still holds
    // is left alone.
    await store.revokeAccountMachine(user.userId, mine);
    const lateToken = `pg-s4-${uid()}`;
    await store.createSession(session(lateToken, mine, endedAt + 60_000));
    await store.expireInstallationSessions(user.userId, mine, endedAt + 2000);
    expect((await store.getSession(lateToken))!.expiresAt).toBe(endedAt + 60_000);

    // The removal drops a machine's name: NULL, not the word "null".
    expect(await store.setAccountMachineLabel(user.userId, mine, null)).toBe(true);
    expect((await store.listAccountMachines(user.userId))[0]?.label).toBeNull();
    expect(await store.setAccountMachineLabel(user.userId, mine, "Renamed")).toBe(true);
    expect((await store.listAccountMachines(user.userId))[0]?.label).toBe("Renamed");
  });

  it("claim handshake: claim, conflict, confirm-and-bind, deny (migration 0010 SQL)", async () => {
    const owner = accountUser();
    const rival = accountUser();
    await store.createAccountUser(owner);
    await store.createAccountUser(rival);
    const installationId = uid();
    await store.upsertInstallation({ installationId, pubKeyB58: `pk${uid()}`.slice(0, 64), createdAt: nowMs });

    const deviceCode = `dc-${uid()}`;
    await store.createDeviceAuth({
      deviceCode,
      installationId,
      userCode: `UC${uid().slice(0, 6).toUpperCase()}`,
      verifyUrl: "https://example.com/verify",
      expiresAt: nowMs + 15 * 60 * 1000,
      approved: false,
      claimedByUserId: null,
      claimedLabel: null,
      claimedAt: null,
      claimConfirmedAt: null,
    });

    // Claim by the owner; a rival's claim on the pending code conflicts;
    // the owner's own re-claim refreshes idempotently.
    expect(await store.claimDeviceByUserCode((await store.getDeviceAuth(deviceCode))!.userCode, owner.userId, "Laptop", nowMs)).toBe("claimed");
    expect(await store.claimDeviceByUserCode((await store.getDeviceAuth(deviceCode))!.userCode, rival.userId, null, nowMs)).toBe("already_claimed");
    expect(await store.claimDeviceByUserCode((await store.getDeviceAuth(deviceCode))!.userCode, owner.userId, "Laptop 2", nowMs)).toBe("claimed");

    // Reads carry the claim; complete's gate is claimed-set + unconfirmed.
    const pending = await store.getDeviceAuth(deviceCode);
    expect(pending).toMatchObject({ claimedByUserId: owner.userId, claimedLabel: "Laptop 2", claimConfirmedAt: null, approved: false });

    // Confirm flips approved AND claim_confirmed_at; the caller binds.
    const confirmed = await store.resolveDeviceClaim(deviceCode, true, nowMs + 1_000);
    expect(confirmed).toMatchObject({ approved: true, claimConfirmedAt: nowMs + 1_000, claimedByUserId: owner.userId });
    expect(await store.bindMachineToAccount({ userId: owner.userId, installationId, label: confirmed!.claimedLabel, now: nowMs })).toBe("created");

    // Deny path on a fresh code clears the claim without approving.
    const deviceCode2 = `dc2-${uid()}`;
    const userCode2 = `UD${uid().slice(0, 6).toUpperCase()}`;
    // device_codes.installation_id is a real FK on Pg — the installations
    // parent must exist (MemoryStore can't catch this; CI Postgres did).
    const installation2 = uid();
    await store.upsertInstallation({ installationId: installation2, pubKeyB58: `pk${uid()}`.slice(0, 64), createdAt: nowMs });
    await store.createDeviceAuth({
      deviceCode: deviceCode2,
      installationId: installation2,
      userCode: userCode2,
      verifyUrl: "https://example.com/verify",
      expiresAt: nowMs + 15 * 60 * 1000,
      approved: false,
      claimedByUserId: null,
      claimedLabel: null,
      claimedAt: null,
      claimConfirmedAt: null,
    });
    await store.claimDeviceByUserCode(userCode2, rival.userId, null, nowMs);
    const denied = await store.resolveDeviceClaim(deviceCode2, false, nowMs);
    expect(denied).toMatchObject({ approved: false, claimedByUserId: null, claimedLabel: null, claimConfirmedAt: null });
    // Unknown codes resolve to null; unknown userCodes claim to "unknown".
    expect(await store.resolveDeviceClaim(`missing-${uid()}`, true, nowMs)).toBeNull();
    expect(await store.claimDeviceByUserCode(`XX${uid().slice(0, 6).toUpperCase()}`, owner.userId, null, nowMs)).toBe("unknown");
  });

  it("deleteAllUserSessions removes every row of the user only", async () => {
    const user = accountUser();
    const other = accountUser();
    await store.createAccountUser(user);
    await store.createAccountUser(other);
    const mine = [`a-${uid()}`, `b-${uid()}`];
    const theirs = `c-${uid()}`;
    for (const token of mine) {
      await store.createUserSession({ userId: user.userId, createdAt: nowMs, expiresAt: nowMs + 60_000, token });
    }
    await store.createUserSession({ userId: other.userId, createdAt: nowMs, expiresAt: nowMs + 60_000, token: theirs });

    await store.deleteAllUserSessions(user.userId);
    expect(await store.getUserSession(mine[0]!)).toBeNull();
    expect(await store.getUserSession(mine[1]!)).toBeNull();
    expect(await store.getUserSession(theirs)).not.toBeNull();
  });

  it("takeAgentAllowance: atomic daily cap, no overshoot under concurrency (migration 0016)", async () => {
    const user = accountUser();
    await store.createAccountUser(user);
    // Day keys derived from the store clock so the write-time prune (which
    // drops rows older than now - grace) never touches the rows under test.
    const day = utcDayKey(nowMs);
    const nextDay = utcDayKey(nowMs + 24 * 60 * 60 * 1000);

    expect(await store.takeAgentAllowance(user.userId, day, 3, nowMs)).toEqual({ ok: true, used: 1 });
    expect(await store.takeAgentAllowance(user.userId, day, 3, nowMs)).toEqual({ ok: true, used: 2 });
    expect(await store.takeAgentAllowance(user.userId, day, 3, nowMs)).toEqual({ ok: true, used: 3 });
    // Beyond the limit: refused, and the counter still records the attempt.
    expect(await store.takeAgentAllowance(user.userId, day, 3, nowMs)).toEqual({ ok: false, used: 4 });
    // A different UTC day is a fresh allowance.
    expect(await store.takeAgentAllowance(user.userId, nextDay, 3, nowMs)).toEqual({ ok: true, used: 1 });

    // Concurrent takes (the serverless race): the row lock serializes the
    // upsert-increments, so exactly `limit` of them are ok and every take
    // observes its own distinct post-increment count — no overshoot.
    const rival = accountUser();
    await store.createAccountUser(rival);
    const results = await Promise.all(
      Array.from({ length: 12 }, () => store.takeAgentAllowance(rival.userId, day, 5, nowMs)),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(5);
    expect(results.map((r) => r.used).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  });
});
