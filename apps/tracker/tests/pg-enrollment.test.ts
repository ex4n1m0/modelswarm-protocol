// Pg-backed enrollment round-trip: the same flows as enrollment.test.ts but
// against a REAL Postgres (DATABASE_URL; skipped otherwise). Exists because
// v0.2.4 shipped an ON CONFLICT that only fails against real Postgres — the
// MemoryStore suite cannot catch SQL-level breakage.
import { execSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import * as deviceStart from "@/app/api/v1/auth/device/start/route";
import * as deviceComplete from "@/app/api/v1/auth/device/complete/route";
import * as deviceLogin from "@/app/api/v1/auth/device/login/route";
import * as deviceLogout from "@/app/api/v1/auth/device/logout/route";
import * as machineHeartbeatRoute from "@/app/api/v1/account/machines/[installationId]/heartbeat/route";
import * as registerRoute from "@/app/api/v1/peers/register/route";
import { ACCOUNT_SESSION_TTL_MS, ROOM_MOVES_PER_HOUR, ROOM_MOVES_WINDOW_MS } from "@/lib/constants";
import { initTrackerContext } from "@/lib/context";
import { hashPassword } from "@/lib/passwords";
import { PgStore } from "@/lib/store";
import { keyPairIds, makeKeypair, seedActiveProfile, signedRequest, testManifest } from "./helpers";
import { databaseEnv } from "./database-env";

const dbUrl = process.env.DATABASE_URL;
/** A room id: what the app derives from the room word (32 lowercase hex). */
const ROOM = "0123456789abcdef0123456789abcdef";

describe.skipIf(!dbUrl)("Pg enrollment round-trip", () => {
  let store: PgStore;
  let nowMs: number;
  let profileId: string;

  beforeAll(() => {
    // The CI postgres job migrates before tests; local runs may not have.
    execSync("npm run db:migrate", {
      env: databaseEnv(dbUrl),
      stdio: "pipe",
    });
    nowMs = 1_800_000_000_000;
    store = new PgStore(dbUrl!, () => nowMs);
    initTrackerContext({
      store,
      now: () => nowMs,
      adminToken: "test-admin-token",
    });
  }, 60_000);

  it("device start -> approve by user code -> complete -> register, all on Postgres", async () => {
    const rigLike = { ctx: { now: () => nowMs }, store } as unknown as Parameters<
      typeof seedActiveProfile
    >[0];
    profileId = await seedActiveProfile(rigLike, testManifest());

    const keys = makeKeypair();
    const ids = keyPairIds(keys);
    const ip = { "x-forwarded-for": "203.0.113.50" };

    const startRes = await deviceStart.POST(
      new Request("http://t.local/api/v1/auth/device/start", {
        method: "POST",
        headers: { "content-type": "application/json", ...ip },
        body: JSON.stringify({ installationId: ids.installationId, pubKey: ids.pubKeyB58 }),
      }),
    );
    expect(startRes.status).toBe(200);
    const start = (await startRes.json()) as { deviceCode: string; userCode: string };
    expect(start.userCode).toMatch(/^[A-Z2-9]{8}$/);

    // A retry of device/start must not 500 (the peer_keys history insert).
    const retryRes = await deviceStart.POST(
      new Request("http://t.local/api/v1/auth/device/start", {
        method: "POST",
        headers: { "content-type": "application/json", ...ip },
        body: JSON.stringify({ installationId: ids.installationId, pubKey: ids.pubKeyB58 }),
      }),
    );
    expect(retryRes.status).toBe(200);

    expect(await store.approveDeviceByUserCode(start.userCode)).toBe(true);

    const completeRes = await deviceComplete.POST(
      signedRequest(
        keys,
        ids.installationId,
        "",
        "/api/v1/auth/device/complete",
        JSON.stringify({ deviceCode: start.deviceCode }),
        () => nowMs,
        { ip: ip["x-forwarded-for"] },
      ),
    );
    expect(completeRes.status).toBe(200);
    const session = (await completeRes.json()) as { token: string };
    expect(session.token.length).toBeGreaterThanOrEqual(32);

    const registerRes = await registerRoute.POST(
      signedRequest(
        keys,
        ids.installationId,
        session.token,
        "/api/v1/peers/register",
        JSON.stringify({
          peerId: ids.peerId,
          addresses: ["/ip4/10.0.0.9/tcp/4001"],
          profiles: [profileId],
          maxSlots: 1,
          runtime: { name: "llama.cpp", build: "b11407" },
        }),
        () => nowMs,
        { ip: ip["x-forwarded-for"] },
      ),
    );
    expect(registerRes.status).toBe(200);
    const reg = (await registerRes.json()) as { leaseId: string };
    expect(reg.leaseId).toBeTruthy();
  });

  it("auto-approval (DEVICE_AUTO_APPROVE) enrolls with no owner action on Postgres", async () => {
    initTrackerContext({
      store,
      now: () => nowMs,
      adminToken: "test-admin-token",
      autoApproveDevices: true,
    });

    const keys = makeKeypair();
    const ids = keyPairIds(keys);
    const startRes = await deviceStart.POST(
      new Request("http://tracker.local/api/v1/auth/device/start", {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.30" },
        body: JSON.stringify({ installationId: ids.installationId, pubKey: ids.pubKeyB58 }),
      }),
    );
    expect(startRes.status).toBe(200);
    const start = (await startRes.json()) as { deviceCode: string };

    // No approval step of any kind — the code was born approved.
    const completeRes = await deviceComplete.POST(
      signedRequest(
        keys,
        ids.installationId,
        "",
        "/api/v1/auth/device/complete",
        JSON.stringify({ deviceCode: start.deviceCode }),
        () => nowMs,
        { ip: "198.51.100.30" },
      ),
    );
    expect(completeRes.status).toBe(200);
    const session = (await completeRes.json()) as { token: string };
    expect(session.token.length).toBeGreaterThanOrEqual(32);
  });

  it("ADR-046 device login, a repeated sign-in, the sliding heartbeat and logout, all on Postgres", async () => {
    // 9 + 16 = 25 characters: a user name is at most 32, and this one is
    // typed into the real sign-in route below.
    const userName = `pg-login-${randomBytes(8).toString("hex")}`;
    const password = "correct-horse-battery";
    const userId = randomBytes(16).toString("hex");
    await store.createAccountUser({ userId, userName, passwordHash: await hashPassword(password), displayName: "Pg Login", createdAt: nowMs });

    const keys = makeKeypair();
    const ids = keyPairIds(keys);
    const ip = "198.51.100.44";
    const startRes = await deviceStart.POST(
      new Request("http://tracker.local/api/v1/auth/device/start", {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": ip },
        body: JSON.stringify({ installationId: ids.installationId, pubKey: ids.pubKeyB58 }),
      }),
    );
    expect(startRes.status).toBe(200);

    const signIn = () =>
      deviceLogin.POST(
        signedRequest(
          keys,
          ids.installationId,
          "",
          "/api/v1/auth/device/login",
          JSON.stringify({ userName, password }),
          () => nowMs,
          { ip },
        ),
      );
    const loginRes = await signIn();
    expect(loginRes.status).toBe(200);
    const login = (await loginRes.json()) as { token: string; expiresAt: string; account: { userId: string } };
    expect(login.account.userId).toBe(userId);
    expect(Date.parse(login.expiresAt) - nowMs).toBe(ACCOUNT_SESSION_TTL_MS);

    // A repeated sign-in under the same account: the upsert leaves one active
    // row and an owner-set label alone.
    await store.setAccountMachineLabel(userId, ids.installationId, "Pg Box");
    nowMs += 60_000; // a fresh per-installation rate window
    const secondRes = await signIn();
    expect(secondRes.status).toBe(200);
    const second = (await secondRes.json()) as { token: string };
    expect(await store.listAccountMachines(userId)).toEqual([
      expect.objectContaining({ installationId: ids.installationId, status: "active", label: "Pg Box" }),
    ]);

    // Sliding: a heartbeat twenty days later moves the expiry thirty days
    // ahead of THAT moment (the column keeps millisecond precision).
    nowMs += 20 * 24 * 60 * 60 * 1000;
    const beatRes = await machineHeartbeatRoute.POST(
      signedRequest(
        keys,
        ids.installationId,
        login.token,
        `/api/v1/account/machines/${ids.installationId}/heartbeat`,
        "{}",
        () => nowMs,
        { ip },
      ),
      { params: Promise.resolve({ installationId: ids.installationId }) },
    );
    expect(beatRes.status).toBe(200);
    expect((await store.getSession(login.token))!.expiresAt).toBe(nowMs + ACCOUNT_SESSION_TTL_MS);

    // A room (migration 0013) rides the same UPDATE: a present roomId is
    // stored, an absent one keeps it, a present null clears it — read back
    // through listAccountMachines.
    const roomBeat = (body: string) =>
      machineHeartbeatRoute.POST(
        signedRequest(keys, ids.installationId, login.token, `/api/v1/account/machines/${ids.installationId}/heartbeat`, body, () => nowMs, {
          ip,
        }),
        { params: Promise.resolve({ installationId: ids.installationId }) },
      );
    const row = async () => (await store.listAccountMachines(userId))[0];
    expect((await roomBeat(JSON.stringify({ roomId: ROOM }))).status).toBe(200);
    expect((await row())?.roomId).toBe(ROOM);
    expect((await roomBeat("{}")).status).toBe(200);
    expect((await row())?.roomId).toBe(ROOM);
    expect((await roomBeat(JSON.stringify({ roomId: null }))).status).toBe(200);
    expect((await row())?.roomId).toBeNull();
    // Every binding starts with no room: binding the machine again clears it.
    const labelled = (await row())?.label ?? null;
    expect(
      await store.bindMachineToAccount({ userId, installationId: ids.installationId, label: labelled, now: nowMs }),
    ).toBe("created");
    expect((await row())?.roomId).toBeNull();
    expect((await roomBeat(JSON.stringify({ roomId: ROOM }))).status).toBe(200);
    expect((await row())?.roomId).toBe(ROOM);

    expect(await store.hasLiveSession(ids.installationId, nowMs)).toBe(true);
    // Logout with the OLDER of the two sessions: only that session ends — the
    // binding stays for the newer one (a sign-out that lands after a newer
    // sign-in must not revoke it).
    const olderLogout = await deviceLogout.POST(
      signedRequest(keys, ids.installationId, login.token, "/api/v1/auth/device/logout", "{}", () => nowMs, { ip }),
    );
    expect(olderLogout.status).toBe(200);
    expect((await store.listAccountMachines(userId))[0]?.status).toBe("active");
    expect((await store.getSession(login.token))!.expiresAt).toBe(nowMs);
    expect(await store.extendSession(login.token, nowMs, nowMs + 1000)).toBe(false);
    expect(await store.hasLiveSession(ids.installationId, nowMs)).toBe(true);
    // Logout: the binding is revoked, the last session is aged out and stays
    // as a row (the census tombstone), and an ended session is never revived.
    const logoutRes = await deviceLogout.POST(
      signedRequest(keys, ids.installationId, second.token, "/api/v1/auth/device/logout", "{}", () => nowMs, { ip }),
    );
    expect(logoutRes.status).toBe(200);
    expect((await store.listAccountMachines(userId))[0]?.status).toBe("revoked");
    expect((await store.getSession(second.token))!.expiresAt).toBe(nowMs);
    expect(await store.extendSession(second.token, nowMs, nowMs + 1000)).toBe(false);
    expect(await store.hasLiveSession(ids.installationId, nowMs)).toBe(false);
  });

  it("ADR-046 endAccountDevices on Postgres: the account's bindings are revoked and their sessions aged out", async () => {
    // 9 + 16 = 25 characters: a user name is at most 32.
    const userName = `pg-reset-${randomBytes(8).toString("hex")}`;
    const password = "correct-horse-battery";
    const userId = randomBytes(16).toString("hex");
    await store.createAccountUser({ userId, userName, passwordHash: await hashPassword(password), displayName: "Pg Reset", createdAt: nowMs });

    const keys = makeKeypair();
    const ids = keyPairIds(keys);
    const ip = "198.51.100.45";
    const startRes = await deviceStart.POST(
      new Request("http://tracker.local/api/v1/auth/device/start", {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": ip },
        body: JSON.stringify({ installationId: ids.installationId, pubKey: ids.pubKeyB58 }),
      }),
    );
    expect(startRes.status).toBe(200);
    const loginRes = await deviceLogin.POST(
      signedRequest(keys, ids.installationId, "", "/api/v1/auth/device/login", JSON.stringify({ userName, password }), () => nowMs, { ip }),
    );
    expect(loginRes.status).toBe(200);
    const login = (await loginRes.json()) as { token: string };
    nowMs += 60_000;

    expect(await store.endAccountDevices(userId, nowMs)).toEqual([ids.installationId]);
    expect(await store.endAccountDevices(userId, nowMs)).toEqual([]);
    expect((await store.listAccountMachines(userId))[0]?.status).toBe("revoked");
    expect((await store.getSession(login.token))!.expiresAt).toBe(nowMs);
  });

  it("room moves (migration 0014) on Postgres: ten moves a window are taken, the eleventh is refused, repeating a room is free, so is leaving, and the window closes on the millisecond", async () => {
    // The UPDATE computes room, window and count from the old row in one
    // statement — the MemoryStore suite cannot catch a SQL-level slip, so
    // the core of tests/account-heartbeat.test.ts runs here through the route.
    // 8 + 10 = 18 characters: a user name is at most 32.
    const userName = `pg-room-${randomBytes(5).toString("hex")}`;
    const password = "correct-horse-battery";
    const userId = randomBytes(16).toString("hex");
    await store.createAccountUser({ userId, userName, passwordHash: await hashPassword(password), displayName: "Pg Room", createdAt: nowMs });

    const keys = makeKeypair();
    const ids = keyPairIds(keys);
    const ip = "198.51.100.46";
    const startRes = await deviceStart.POST(
      new Request("http://tracker.local/api/v1/auth/device/start", {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": ip },
        body: JSON.stringify({ installationId: ids.installationId, pubKey: ids.pubKeyB58 }),
      }),
    );
    expect(startRes.status).toBe(200);
    const loginRes = await deviceLogin.POST(
      signedRequest(keys, ids.installationId, "", "/api/v1/auth/device/login", JSON.stringify({ userName, password }), () => nowMs, { ip }),
    );
    expect(loginRes.status).toBe(200);
    const login = (await loginRes.json()) as { token: string };
    nowMs += 60_000; // a fresh per-installation rate window

    const roomBeat = async (roomId: string | null) => {
      const res = await machineHeartbeatRoute.POST(
        signedRequest(
          keys,
          ids.installationId,
          login.token,
          `/api/v1/account/machines/${ids.installationId}/heartbeat`,
          JSON.stringify({ roomId }),
          () => nowMs,
          { ip },
        ),
        { params: Promise.resolve({ installationId: ids.installationId }) },
      );
      expect(res.status).toBe(200);
      return ((await res.json()) as { roomAccepted: boolean }).roomAccepted;
    };
    const row = async () => (await store.listAccountMachines(userId))[0];
    const ROOM_2 = "c3".repeat(16);

    // Bound, never in a room: the read answers null — undefined for no active row.
    expect(await store.accountMachineRoom(ids.installationId)).toBeNull();
    expect(await store.accountMachineRoom(randomBytes(16).toString("hex"))).toBeUndefined();
    expect(await row()).toMatchObject({ roomId: null, roomMoves: 0, roomWindowStartedAt: null });

    // (a) Alternating two rooms — every heartbeat a move. Ten are taken, and
    // the eleventh is refused: the room stays, the count still moves.
    const asked = (i: number) => (i % 2 === 0 ? ROOM : ROOM_2);
    for (let i = 0; i < ROOM_MOVES_PER_HOUR; i++) {
      expect(await roomBeat(asked(i)), `move ${i + 1}`).toBe(true);
      expect((await row())?.roomId).toBe(asked(i));
    }
    const openedAt = nowMs;
    const tenth = asked(ROOM_MOVES_PER_HOUR - 1);
    expect(await row()).toMatchObject({ roomMoves: ROOM_MOVES_PER_HOUR, roomWindowStartedAt: openedAt });
    nowMs += 60_000;
    expect(await roomBeat(asked(ROOM_MOVES_PER_HOUR))).toBe(false);
    expect(await row()).toMatchObject({ roomId: tenth, roomMoves: ROOM_MOVES_PER_HOUR + 1, roomWindowStartedAt: openedAt, lastSeenAt: nowMs });
    expect(await store.accountMachineRoom(ids.installationId)).toBe(tenth);

    // (b) Repeating the stored room is free — also once the window has
    // closed, where no repeat opens the next one. The ten moves that follow
    // are all taken, the first opening the new window; the eleventh is refused.
    nowMs += ROOM_MOVES_WINDOW_MS;
    for (let i = 0; i < 30; i++) {
      expect(await roomBeat(tenth), `repeat ${i + 1}`).toBe(true);
    }
    expect(await row()).toMatchObject({ roomId: tenth, roomMoves: ROOM_MOVES_PER_HOUR + 1, roomWindowStartedAt: openedAt });
    nowMs += 60_000; // a fresh per-installation rate window
    for (let i = 0; i < ROOM_MOVES_PER_HOUR; i++) {
      expect(await roomBeat(asked(i)), `move ${i + 1}`).toBe(true);
    }
    expect(await row()).toMatchObject({ roomId: asked(ROOM_MOVES_PER_HOUR - 1), roomMoves: ROOM_MOVES_PER_HOUR, roomWindowStartedAt: nowMs });
    expect(await roomBeat(asked(ROOM_MOVES_PER_HOUR))).toBe(false);
    expect(await row()).toMatchObject({ roomMoves: ROOM_MOVES_PER_HOUR + 1, roomWindowStartedAt: nowMs });

    // (c) Leaving is free — over the limit too. The present null is taken
    // (the row is in no room) and touches neither column: no window opens,
    // nothing is counted. So the allowance is what it was: naming a room is
    // still refused, and still counts.
    const secondOpenedAt = nowMs;
    nowMs += 60_000;
    expect(await roomBeat(null)).toBe(true);
    expect(await row()).toMatchObject({ roomId: null, roomMoves: ROOM_MOVES_PER_HOUR + 1, roomWindowStartedAt: secondOpenedAt, lastSeenAt: nowMs });
    expect(await store.accountMachineRoom(ids.installationId)).toBeNull();
    expect(await roomBeat(ROOM)).toBe(false);
    expect(await row()).toMatchObject({ roomId: null, roomMoves: ROOM_MOVES_PER_HOUR + 2, roomWindowStartedAt: secondOpenedAt });

    // (d) The window boundary, to the millisecond. One millisecond short of
    // the hour the window is still open — the move is refused. At the hour
    // it has closed — the move is taken, opens the next window and is its
    // first — and the move after that is the second of that window.
    nowMs = secondOpenedAt + ROOM_MOVES_WINDOW_MS - 1;
    expect(await roomBeat(ROOM_2)).toBe(false);
    expect(await row()).toMatchObject({ roomId: null, roomMoves: ROOM_MOVES_PER_HOUR + 3, roomWindowStartedAt: secondOpenedAt });
    nowMs += 1;
    expect(await roomBeat(ROOM_2)).toBe(true);
    expect(await row()).toMatchObject({ roomId: ROOM_2, roomMoves: 1, roomWindowStartedAt: nowMs });
    const thirdOpenedAt = nowMs;
    expect(await roomBeat(ROOM)).toBe(true);
    expect(await row()).toMatchObject({ roomId: ROOM, roomMoves: 2, roomWindowStartedAt: thirdOpenedAt });
  });
});
