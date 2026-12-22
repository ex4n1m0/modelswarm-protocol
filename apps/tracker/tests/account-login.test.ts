// Device sign-in (ADR-046): POST /api/v1/auth/device/login and /logout — the
// DeepMulti client proves the account (user name + password) and itself (the
// signed envelope) in one request, and the machine joins the account with no
// dashboard approval. Same rig as tests/account.test.ts: real route handlers
// with Request objects against MemoryStore via makeRig.

import { beforeEach, describe, expect, it } from "vitest";
import * as signupRoute from "@/app/api/v1/account/signup/route";
import * as websiteLoginRoute from "@/app/api/v1/account/login/route";
import * as resetPasswordRoute from "@/app/api/v1/admin/account/reset-password/route";
import * as machinesRoute from "@/app/api/v1/account/machines/route";
import * as directoryRoute from "@/app/api/v1/account/directory/route";
import * as machineHeartbeatRoute from "@/app/api/v1/account/machines/[installationId]/heartbeat/route";
import * as deviceStart from "@/app/api/v1/auth/device/start/route";
import * as loginRoute from "@/app/api/v1/auth/device/login/route";
import * as logoutRoute from "@/app/api/v1/auth/device/logout/route";
import { ACCOUNT_SESSION_TTL_MS, LOGIN_FAILURES_PER_NAME_PER_MINUTE } from "@/lib/constants";
import type { KeyPair } from "@/lib/crypto";
import { hashPassword } from "@/lib/passwords";
import { keyPairIds, makeKeypair, makeRig, signedRequest } from "./helpers";

const PASSWORD = "Correct-Horse-Battery-42!";
const DAY = 24 * 60 * 60 * 1000;
/** A room id: what the app derives from the room word (32 lowercase hex).
 *  The tracker stores it as given and never sees the word. */
const ROOM = "0123456789abcdef0123456789abcdef";

let rig: ReturnType<typeof makeRig>;
let ipCounter = 1;

beforeEach(() => {
  rig = makeRig({ accountSignupOpen: true, adminToken: "test-admin-token" });
  ipCounter = 1;
});

const nextIp = () => `198.51.100.${(ipCounter++ % 250) + 1}`;

function jsonPost(path: string, body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`http://tracker.local${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

async function createAccount(userName: string, displayName = "Test User"): Promise<{ userId: string; cookie: string }> {
  const res = await signupRoute.POST(
    jsonPost("/api/v1/account/signup", { userName, password: PASSWORD, displayName }, { "x-forwarded-for": nextIp() }),
  );
  if (res.status !== 201) throw new Error(`signup failed: ${res.status} ${await res.text()}`);
  const body = (await res.json()) as { userId: string };
  const setCookie = res.headers.get("set-cookie") ?? "";
  const token = /msw_session=([0-9a-f]+)/.exec(setCookie)?.[1];
  if (!token) throw new Error(`signup set no session cookie: ${setCookie}`);
  return { userId: body.userId, cookie: `msw_session=${token}` };
}

/** Introduce a device: /auth/device/start registers its public key, which
 *  the sign-in envelope is verified against. */
async function introduceDevice(): Promise<{ keys: KeyPair; installationId: string }> {
  const keys = makeKeypair();
  const { installationId, pubKeyB58 } = keyPairIds(keys);
  const res = await deviceStart.POST(
    jsonPost("/api/v1/auth/device/start", { installationId, pubKey: pubKeyB58 }, { "x-forwarded-for": nextIp() }),
  );
  if (res.status !== 200) throw new Error(`device/start failed: ${res.status} ${await res.text()}`);
  return { keys, installationId };
}

interface Device {
  keys: KeyPair;
  installationId: string;
}

interface SignedIn extends Device {
  session: string;
}

async function signIn(
  device: Device,
  userName: string,
  password: unknown = PASSWORD,
  move = false,
): Promise<Response> {
  const body: Record<string, unknown> = { userName, password };
  if (move) body.move = true;
  return loginRoute.POST(
    signedRequest(
      device.keys,
      device.installationId,
      "",
      "/api/v1/auth/device/login",
      JSON.stringify(body),
      rig.ctx.now,
      { ip: nextIp() },
    ),
  );
}

async function signInOk(device: Device, userName: string): Promise<SignedIn> {
  const res = await signIn(device, userName);
  if (res.status !== 200) throw new Error(`login failed: ${res.status} ${await res.text()}`);
  const body = (await res.json()) as { token: string };
  return { ...device, session: body.token };
}

function directory(m: SignedIn): Promise<Response> {
  return directoryRoute.GET(
    signedRequest(m.keys, m.installationId, m.session, "/api/v1/account/directory", undefined, rig.ctx.now, { ip: nextIp() }),
  );
}

function beat(m: SignedIn, body = "{}"): Promise<Response> {
  return machineHeartbeatRoute.POST(
    signedRequest(
      m.keys,
      m.installationId,
      m.session,
      `/api/v1/account/machines/${m.installationId}/heartbeat`,
      body,
      rig.ctx.now,
      { ip: nextIp() },
    ),
    { params: Promise.resolve({ installationId: m.installationId }) },
  );
}

async function machinesOf(
  cookie: string,
): Promise<Array<{ installationId: string; status: string; label: string | null; roomSuffix: string | null }>> {
  const res = await machinesRoute.GET(
    new Request("http://tracker.local/api/v1/account/machines", { headers: { cookie, "x-forwarded-for": nextIp() } }),
  );
  if (res.status !== 200) throw new Error(`machines failed: ${res.status} ${await res.text()}`);
  return ((await res.json()) as { machines: Array<{ installationId: string; status: string; label: string | null; roomSuffix: string | null }> })
    .machines;
}

describe("device login (ADR-046)", () => {
  it("signs a machine into an account by itself, the user name typed in another case: the binding, an account session, and a directory row — no dashboard approval", async () => {
    const acct = await createAccount("Alice");
    const device = await introduceDevice();

    const res = await signIn(device, "aLiCe"); // the schema lower-cases the user name
    expect(res.status).toBe(200);
    const body = (await res.json()) as { token: string; expiresAt: string; account: { userId: string; userName: string; displayName: string } };
    expect(body.token).toMatch(/^[0-9a-f]{64}$/);
    expect(Date.parse(body.expiresAt) - rig.nowMs).toBe(ACCOUNT_SESSION_TTL_MS);
    expect(body.account).toEqual({ userId: acct.userId, userName: "alice", displayName: "Test User" });

    // The website's machine list shows it active, with no owner-set label,
    // and in no room until it says otherwise.
    const rows = await machinesOf(acct.cookie);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ installationId: device.installationId, status: "active", label: null, roomSuffix: null });

    // And the machine's own directory (signed + its new session) answers 200
    // with no dashboard approval — empty until the machine reports its room
    // (the directory is scoped to the caller's room, migration 0013), then it
    // lists the machine with that room.
    const m = { ...device, session: body.token };
    const dir = await directory(m);
    expect(dir.status).toBe(200);
    expect(((await dir.json()) as { machines: unknown[] }).machines).toEqual([]);
    expect((await beat(m, JSON.stringify({ roomId: ROOM }))).status).toBe(200);
    const listed = await directory(m);
    expect(listed.status).toBe(200);
    const dirBody = (await listed.json()) as { machines: Array<{ installationId: string; roomId: string | null }> };
    expect(dirBody.machines.map((row) => ({ installationId: row.installationId, roomId: row.roomId }))).toEqual([
      { installationId: device.installationId, roomId: ROOM },
    ]);
  });

  it("a wrong password and an unknown user name answer the byte-identical 401, and nothing is bound", async () => {
    const acct = await createAccount("alice");
    const device = await introduceDevice();

    const wrong = await signIn(device, "alice", "not-the-password");
    const unknown = await signIn(device, "nobody", PASSWORD);
    const wrongText = await wrong.text();
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(await unknown.text()).toBe(wrongText);
    expect((JSON.parse(wrongText) as { error: { code: string } }).error.code).toBe("invalid_credentials");
    expect(await machinesOf(acct.cookie)).toEqual([]);
  });

  it("only an introduced key may sign in: an unknown installation and a tampered body are refused, and no password check runs for them", async () => {
    await createAccount("alice");
    const keys = makeKeypair();
    const { installationId } = keyPairIds(keys);
    const stranger = { keys, installationId };

    const unknown = await signIn(stranger, "alice");
    expect(unknown.status).toBe(401);
    expect(((await unknown.json()) as { error: { code: string } }).error.code).toBe("unknown_installation");

    const device = await introduceDevice();
    const tampered = await loginRoute.POST(
      signedRequest(device.keys, device.installationId, "", "/api/v1/auth/device/login", JSON.stringify({ userName: "alice", password: PASSWORD }), rig.ctx.now, {
        ip: nextIp(),
        tamperBodyDigest: true,
      }),
    );
    expect(tampered.status).toBe(401);
    expect(((await tampered.json()) as { error: { code: string } }).error.code).toBe("unauthorized");
  });

  it("a machine active under another account is refused with the owner's masked user name (a***); move:true moves it", async () => {
    const alice = await createAccount("alice");
    const bob = await createAccount("bob");
    const device = await introduceDevice();
    await signInOk(device, "alice");

    const refused = await signIn(device, "bob");
    expect(refused.status).toBe(409);
    const refusedBody = (await refused.json()) as { error: { code: string; message: string } };
    expect(refusedBody.error.code).toBe("already_bound");
    expect(refusedBody.error.message).toBe("device is already bound to another account (a***)");
    expect((await machinesOf(alice.cookie))[0]?.status).toBe("active");

    const moved = await signIn(device, "bob", PASSWORD, true);
    expect(moved.status).toBe(200);
    expect((await machinesOf(alice.cookie))[0]?.status).toBe("revoked");
    const bobs = await machinesOf(bob.cookie);
    expect(bobs.map((m) => [m.installationId, m.status])).toEqual([[device.installationId, "active"]]);
  });

  it("signing in again under the same account keeps the binding and an owner-set label, with a fresh token each time", async () => {
    const acct = await createAccount("alice");
    const device = await introduceDevice();
    const first = await signInOk(device, "alice");
    await rig.store.setAccountMachineLabel(acct.userId, device.installationId, "Office");
    rig.advance(60_000); // a fresh per-installation rate window

    const second = await signInOk(device, "alice");
    expect(second.session).not.toBe(first.session);
    const rows = await machinesOf(acct.cookie);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "active", label: "Office" });
    // Both sessions work: an installation may hold more than one.
    expect((await directory(first)).status).toBe(200);
    expect((await directory(second)).status).toBe(200);
  });

  it("six sign-in attempts per installation per minute, then 429 — from any IP", async () => {
    await createAccount("alice");
    const device = await introduceDevice();
    // A different user name each time, so only the installation's bucket fills.
    for (let attempt = 0; attempt < 6; attempt += 1) {
      expect((await signIn(device, `nobody${attempt}`, "wrong")).status).toBe(401);
    }
    const seventh = await signIn(device, "alice", PASSWORD);
    expect(seventh.status).toBe(429);
    expect(((await seventh.json()) as { error: { code: string } }).error.code).toBe("rate_limited");

    // The window rolls over with the clock: the right password then works.
    rig.advance(60_000);
    expect((await signIn(device, "alice")).status).toBe(200);
  });

  it("five failed sign-ins per USER NAME per minute, whoever asks — a fresh key and a fresh IP change nothing", async () => {
    await createAccount("alice");
    // Three devices, each with its own installation bucket, all naming the same account.
    const devices = [await introduceDevice(), await introduceDevice(), await introduceDevice()];
    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect((await signIn(devices[attempt % 2]!, "alice", "wrong")).status).toBe(401);
    }
    const sixth = await signIn(devices[2]!, "alice", PASSWORD);
    expect(sixth.status).toBe(429);
    expect(((await sixth.json()) as { error: { code: string } }).error.code).toBe("rate_limited");

    // Another account is not affected, and the window rolls over with the clock.
    await createAccount("bob");
    expect((await signIn(devices[2]!, "bob")).status).toBe(200);
    rig.advance(60_000);
    // devices[2] is bob's now; a device that only failed signs in as alice.
    expect((await signIn(devices[0]!, "alice")).status).toBe(200);
  });

  it("the website's login counts the same failures per user name", async () => {
    await createAccount("alice");
    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect(
        (
          await websiteLoginRoute.POST(
            jsonPost("/api/v1/account/login", { userName: "alice", password: "wrong" }, { "x-forwarded-for": nextIp() }),
          )
        ).status,
      ).toBe(401);
    }
    const sixth = await websiteLoginRoute.POST(
      jsonPost("/api/v1/account/login", { userName: "alice", password: PASSWORD }, { "x-forwarded-for": nextIp() }),
    );
    expect(sixth.status).toBe(429);
  });

  it("the per-name failure bucket keys on the LOWER-CASED name: failures typed in any case fill one bucket", async () => {
    await createAccount("Alice");
    const device = await introduceDevice();
    for (const typed of ["Alice", "ALICE", "aLiCe", "alice", "AlIcE"]) {
      expect((await signIn(device, typed, "wrong")).status).toBe(401);
    }
    // Five failures under ONE key — the one the schema normalizes to. No
    // bucket exists under any spelling the caller used.
    expect(rig.ctx.limiter.reached("login-fail:alice", LOGIN_FAILURES_PER_NAME_PER_MINUTE)).toBe(true);
    for (const typed of ["Alice", "ALICE", "aLiCe", "AlIcE"]) {
      expect(rig.ctx.limiter.reached(`login-fail:${typed}`, 1), typed).toBe(false);
    }
    // So the next attempt is refused, right password or not, in any case.
    expect((await signIn(device, "alICe")).status).toBe(429);

    // The website's login writes to the same lower-cased key.
    await createAccount("Bob");
    for (const typed of ["Bob", "BOB", "bOb", "boB", "bob"]) {
      expect(
        (
          await websiteLoginRoute.POST(
            jsonPost("/api/v1/account/login", { userName: typed, password: "wrong" }, { "x-forwarded-for": nextIp() }),
          )
        ).status,
      ).toBe(401);
    }
    expect(rig.ctx.limiter.reached("login-fail:bob", LOGIN_FAILURES_PER_NAME_PER_MINUTE)).toBe(true);
    expect(rig.ctx.limiter.reached("login-fail:Bob", 1)).toBe(false);
    const refused = await websiteLoginRoute.POST(
      jsonPost("/api/v1/account/login", { userName: "BoB", password: PASSWORD }, { "x-forwarded-for": nextIp() }),
    );
    expect(refused.status).toBe(429);
  });

  it("the user name is case-insensitive on both sign-ins: signed up as \"Alice\", the website and the device sign in as \"alice\"", async () => {
    const acct = await createAccount("Alice");
    const device = await introduceDevice();

    const web = await websiteLoginRoute.POST(
      jsonPost("/api/v1/account/login", { userName: "ALICE", password: PASSWORD }, { "x-forwarded-for": nextIp() }),
    );
    expect(web.status).toBe(200);
    const token = /msw_session=([0-9a-f]+)/.exec(web.headers.get("set-cookie") ?? "")?.[1];
    expect(token, "the website signs in").toBeTruthy();
    expect((await rig.store.getUserSession(token!))?.userId).toBe(acct.userId);

    const res = await signIn(device, "alice");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { account: { userId: string; userName: string } };
    expect(body.account).toMatchObject({ userId: acct.userId, userName: "alice" });
  });

  it("a name that breaks the user-name rule is refused before any password check: 400 invalid_body, nothing bound", async () => {
    const acct = await createAccount("alice");
    const device = await introduceDevice();
    for (const userName of ["alice@example.com", "al ice", "al", "-alice"]) {
      const res = await signIn(device, userName);
      expect(res.status, JSON.stringify(userName)).toBe(400);
      expect(((await res.json()) as { error: { code: string } }).error.code, JSON.stringify(userName)).toBe("invalid_body");
    }
    expect(await machinesOf(acct.cookie)).toEqual([]);
  });

  it("the sign-in answer may not be cached", async () => {
    await createAccount("alice");
    const device = await introduceDevice();
    const res = await signIn(device, "alice");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("a revoked machine that signs in again keeps the label its owner gave it", async () => {
    const acct = await createAccount("alice");
    const device = await introduceDevice();
    await signInOk(device, "alice");
    await rig.store.setAccountMachineLabel(acct.userId, device.installationId, "Office");
    await rig.store.revokeAccountMachine(acct.userId, device.installationId);
    rig.advance(60_000);

    expect((await signIn(device, "alice")).status).toBe(200);
    const again = await machinesOf(acct.cookie);
    expect(again).toHaveLength(1);
    expect(again[0]).toMatchObject({ status: "active", label: "Office" });
  });

  it("a password reset ends every machine of the account: bindings revoked, sessions dead", async () => {
    await createAccount("alice");
    const m = await signInOk(await introduceDevice(), "alice");
    expect((await directory(m)).status).toBe(200);

    // The password rule applies to a reset (a reset SETS the password), and
    // it is answered before anything changes: the machine is still signed in.
    const weak = await resetPasswordRoute.POST(
      jsonPost("/api/v1/admin/account/reset-password", { userName: "alice", newPassword: "Password123456" }, { "x-msp-admin": "test-admin-token", "x-forwarded-for": nextIp() }),
    );
    expect(weak.status).toBe(400);
    expect(await weak.json()).toEqual({
      error: {
        code: "invalid_body",
        message: "That password is easy to guess. Use three or four unrelated words, or a long random one.",
        retryable: false,
      },
    });
    expect((await directory(m)).status).toBe(200);

    const res = await resetPasswordRoute.POST(
      jsonPost("/api/v1/admin/account/reset-password", { userName: "alice", newPassword: "a-new-password-123" }, { "x-msp-admin": "test-admin-token", "x-forwarded-for": nextIp() }),
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as { devicesEnded: number }).devicesEnded).toBe(1);
    // The device session is aged out: the directory answers 401, and so would the heartbeat.
    expect((await directory(m)).status).toBe(401);
    // The reset also signed the website out (its sessions are gone): sign in
    // with the new password to see that the binding is revoked.
    const relogin = await websiteLoginRoute.POST(
      jsonPost("/api/v1/account/login", { userName: "alice", password: "a-new-password-123" }, { "x-forwarded-for": nextIp() }),
    );
    expect(relogin.status).toBe(200);
    const token = /msw_session=([0-9a-f]+)/.exec(relogin.headers.get("set-cookie") ?? "")?.[1];
    expect(token, "the new password signs in").toBeTruthy();
    expect((await machinesOf(`msw_session=${token}`))[0]?.status).toBe("revoked");
  });

  it("the password rule is for setting a password, not for using one: an older account's weak password still signs a machine in", async () => {
    // An account made before the rule (2026-12-20), stored as it would be —
    // the sign-up route does not take this password any more.
    await rig.store.createAccountUser({
      userId: "cd".repeat(16),
      userName: "oldaccount",
      passwordHash: await hashPassword("password123"),
      displayName: "Old Account",
      createdAt: rig.nowMs,
    });
    const web = await websiteLoginRoute.POST(
      jsonPost("/api/v1/account/login", { userName: "oldaccount", password: "password123" }, { "x-forwarded-for": nextIp() }),
    );
    expect(web.status).toBe(200);
    const device = await introduceDevice();
    expect((await signIn(device, "oldaccount", "password123")).status).toBe(200);
  });

  it("logout: the binding is revoked and the session dies — the directory answers 401, the heartbeat too, and the row shows revoked", async () => {
    const acct = await createAccount("alice");
    const device = await introduceDevice();
    const m = await signInOk(device, "alice");
    expect((await directory(m)).status).toBe(200);

    const res = await logoutRoute.POST(
      signedRequest(m.keys, m.installationId, m.session, "/api/v1/auth/device/logout", "{}", rig.ctx.now, { ip: nextIp() }),
    );
    expect(res.status).toBe(200);
    expect((await machinesOf(acct.cookie))[0]?.status).toBe("revoked");
    expect((await directory(m)).status).toBe(401);
    expect((await beat(m)).status).toBe(401);
    // The session row stays as the census tombstone.
    expect(await rig.store.countEnrolledInstallations()).toBe(1);
  });

  it("a sign-out that arrives after a newer sign-in ends only its own session — the binding stays", async () => {
    const acct = await createAccount("alice");
    const device = await introduceDevice();
    const older = await signInOk(device, "alice");
    rig.advance(60_000);
    const newer = await signInOk(device, "alice");

    // The OLDER session's sign-out lands now (security review: the request
    // is otherwise unconditional, and would revoke the newer binding).
    const res = await logoutRoute.POST(
      signedRequest(older.keys, older.installationId, older.session, "/api/v1/auth/device/logout", "{}", rig.ctx.now, { ip: nextIp() }),
    );
    expect(res.status).toBe(200);
    expect((await directory(older)).status).toBe(401);
    expect((await machinesOf(acct.cookie))[0]?.status).toBe("active");
    expect((await directory(newer)).status).toBe(200);

    // The newer session's own sign-out ends the binding.
    const last = await logoutRoute.POST(
      signedRequest(newer.keys, newer.installationId, newer.session, "/api/v1/auth/device/logout", "{}", rig.ctx.now, { ip: nextIp() }),
    );
    expect(last.status).toBe(200);
    expect((await machinesOf(acct.cookie))[0]?.status).toBe("revoked");
  });

  it("the heartbeat keeps an account machine signed in: thirty days ahead each time, past the first expiry, until a month without a heartbeat", async () => {
    await createAccount("alice");
    const device = await introduceDevice();
    const m = await signInOk(device, "alice");
    const firstExpiry = rig.nowMs + ACCOUNT_SESSION_TTL_MS;

    rig.advance(20 * DAY);
    const beat1 = await beat(m, JSON.stringify({ signalingDeviceId: "0123456789abcdef", displayName: "OFFICE-PC", roomId: ROOM }));
    expect(beat1.status).toBe(200);
    expect(((await beat1.json()) as { sessionExpiresAt: string }).sessionExpiresAt).toBe(new Date(rig.nowMs + ACCOUNT_SESSION_TTL_MS).toISOString());

    rig.advance(20 * DAY); // past the FIRST expiry: only the extension keeps the token alive
    expect(rig.nowMs).toBeGreaterThan(firstExpiry);
    expect((await directory(m)).status).toBe(200);
    expect((await beat(m)).status).toBe(200);
    const dir = await directory(m);
    expect(((await dir.json()) as { machines: Array<{ label: string | null; signalingDeviceId: string | null; roomId: string | null; chatPeerId: string | null; chatPeerProof: string | null }> }).machines[0]).toEqual({
      installationId: device.installationId,
      label: "OFFICE-PC",
      lastSeenAt: expect.any(String),
      signalingDeviceId: "0123456789abcdef",
      roomId: ROOM, // kept through the bare {} heartbeats (absent means keep)
      chatPeerId: null,
      chatPeerProof: null,
      appVersion: null, // 0017: this heartbeat named no version, and no order was made
      updateOrder: null,
    });

    rig.advance(31 * DAY); // no heartbeat for longer than the window
    expect((await directory(m)).status).toBe(401);
  });

  it("a revoked machine's heartbeat is 404 and extends nothing", async () => {
    const acct = await createAccount("alice");
    const m = await signInOk(await introduceDevice(), "alice");
    await rig.store.revokeAccountMachine(acct.userId, m.installationId);

    const before = (await rig.store.getSession(m.session))!.expiresAt;
    expect((await beat(m)).status).toBe(404);
    expect((await rig.store.getSession(m.session))!.expiresAt).toBe(before);
  });
});
