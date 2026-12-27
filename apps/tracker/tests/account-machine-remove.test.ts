// Removing a computer from the account's list (release 0.21.0): POST
// /api/v1/account/machines/{target}/remove — one machine of the account
// removes another. Who may (both active rows of ONE account, never itself;
// the same 404 for everything else, no existence oracle), what it does (the
// row revoked with its update order, every device session of the machine
// ended, its name dropped), how the computer comes back (the same row,
// unnamed, named again by its heartbeat), and the bound on removals. In the
// same release the website's revoke ends the machine's sessions too, so no
// session outlives its binding — that is here as well. Same rig as
// tests/account-login.test.ts: real route handlers with Request objects
// against MemoryStore via makeRig.

import { beforeEach, describe, expect, it, vi } from "vitest";
import * as signupRoute from "@/app/api/v1/account/signup/route";
import * as machinesRoute from "@/app/api/v1/account/machines/route";
import * as directoryRoute from "@/app/api/v1/account/directory/route";
import * as revokeRoute from "@/app/api/v1/account/machines/[installationId]/revoke/route";
import * as updateRoute from "@/app/api/v1/account/machines/[installationId]/update/route";
import * as removeRoute from "@/app/api/v1/account/machines/[installationId]/remove/route";
import * as machineHeartbeatRoute from "@/app/api/v1/account/machines/[installationId]/heartbeat/route";
import * as deviceStart from "@/app/api/v1/auth/device/start/route";
import * as loginRoute from "@/app/api/v1/auth/device/login/route";
import * as logoutRoute from "@/app/api/v1/auth/device/logout/route";
import type { KeyPair } from "@/lib/crypto";
import { enroll, keyPairIds, makeKeypair, makeRig, signedRequest } from "./helpers";

const PASSWORD = "Correct-Horse-Battery-42!";

let rig: ReturnType<typeof makeRig>;
let ipCounter = 1;

beforeEach(() => {
  rig = makeRig({ accountSignupOpen: true });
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

async function createAccount(userName: string): Promise<{ userId: string; cookie: string }> {
  const res = await signupRoute.POST(
    jsonPost("/api/v1/account/signup", { userName, password: PASSWORD, displayName: "Test User" }, { "x-forwarded-for": nextIp() }),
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
async function introduceDevice(): Promise<Device> {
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

async function signIn(device: Device, userName: string): Promise<Response> {
  return loginRoute.POST(
    signedRequest(
      device.keys,
      device.installationId,
      "",
      "/api/v1/auth/device/login",
      JSON.stringify({ userName, password: PASSWORD }),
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

function directory(m: SignedIn): Promise<Response> {
  return directoryRoute.GET(
    signedRequest(m.keys, m.installationId, m.session, "/api/v1/account/directory", undefined, rig.ctx.now, { ip: nextIp() }),
  );
}

function signOut(m: SignedIn): Promise<Response> {
  return logoutRoute.POST(
    signedRequest(m.keys, m.installationId, m.session, "/api/v1/auth/device/logout", "{}", rig.ctx.now, { ip: nextIp() }),
  );
}

/** One machine's removal of another — an empty body, as the app sends it. */
async function remove(by: SignedIn, target: string, body: unknown = {}): Promise<Response> {
  const path = `/api/v1/account/machines/${target}/remove`;
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return removeRoute.POST(
    signedRequest(by.keys, by.installationId, by.session, path, text, rig.ctx.now, { ip: nextIp() }),
    { params: Promise.resolve({ installationId: target }) },
  );
}

/** One machine's update order for another (migration 0017). */
async function order(by: SignedIn, target: string): Promise<Response> {
  const path = `/api/v1/account/machines/${target}/update`;
  return updateRoute.POST(
    signedRequest(by.keys, by.installationId, by.session, path, "{}", rig.ctx.now, { ip: nextIp() }),
    { params: Promise.resolve({ installationId: target }) },
  );
}

/** The website's own revoke, as the /account page sends it. */
async function revokeOnWebsite(cookie: string, installationId: string): Promise<Response> {
  return revokeRoute.POST(
    jsonPost(`/api/v1/account/machines/${installationId}/revoke`, {}, { cookie, "x-forwarded-for": nextIp() }),
    { params: Promise.resolve({ installationId }) },
  );
}

async function machinesOf(
  cookie: string,
): Promise<Array<{ installationId: string; status: string; label: string | null }>> {
  const res = await machinesRoute.GET(
    new Request("http://tracker.local/api/v1/account/machines", { headers: { cookie, "x-forwarded-for": nextIp() } }),
  );
  if (res.status !== 200) throw new Error(`machines failed: ${res.status} ${await res.text()}`);
  return ((await res.json()) as { machines: Array<{ installationId: string; status: string; label: string | null }> }).machines;
}

async function errorCode(res: Response): Promise<string | undefined> {
  return ((await res.json()) as { error?: { code?: string } }).error?.code;
}

async function rowOf(userId: string, installationId: string) {
  return (await rig.store.listAccountMachines(userId)).find((m) => m.installationId === installationId);
}

/** What logEvent wrote while `run` ran — console.log and console.error are
 *  its two doors (lib/errors.ts). Read before the spies are restored:
 *  restoring clears what they recorded. */
async function loggedWhile(run: () => Promise<void>): Promise<{ lines: string[]; errors: string[] }> {
  const out = vi.spyOn(console, "log").mockImplementation(() => undefined);
  const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    await run();
    return {
      lines: out.mock.calls.map((call) => String(call[0])),
      errors: err.mock.calls.map((call) => String(call[0])),
    };
  } finally {
    out.mockRestore();
    err.mockRestore();
  }
}

// ---------------------------------------------------------------------------

describe("removing a computer from the account's list (release 0.21.0)", () => {
  it("throws the machine out whole — row revoked, its update order cleared, every session of it ended, its name dropped — and says so in one line", async () => {
    const acct = await createAccount("alice");
    const a = await signInOk(await introduceDevice(), "alice");
    const b = await signInOk(await introduceDevice(), "alice");
    // A newer sign-in of the same machine: an installation may hold more
    // than one live session, and ALL of them must end.
    rig.advance(60_000);
    const bNewer = await signInOk(b, "alice");
    await rig.store.setAccountMachineLabel(acct.userId, b.installationId, "Office");
    expect((await order(a, b.installationId)).status).toBe(200);
    const before = (await rowOf(acct.userId, b.installationId))!;

    const logged = vi.spyOn(console, "log").mockImplementation(() => undefined);
    let res: Response | undefined;
    // Read before the spy is restored: restoring clears what it recorded.
    let lines: string[] = [];
    try {
      res = await remove(a, b.installationId);
      lines = logged.mock.calls.map((call) => String(call[0]));
    } finally {
      logged.mockRestore();
    }
    expect(res!.status).toBe(200);
    expect(await res!.json()).toEqual({ removed: true, target: b.installationId, removedBy: a.installationId });

    // One line — who removed whom — and no session token in it.
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('"account_machine_removed"');
    for (const token of [a.session, b.session, bNewer.session]) expect(lines[0], "no token in the log").not.toContain(token);

    // The row: revoked and unnamed — and the SAME row, not one made anew.
    expect(await rowOf(acct.userId, b.installationId)).toMatchObject({ status: "revoked", label: null, addedAt: before.addedAt });
    // The order was this binding's: it does not outlive it (0017).
    expect((await rig.store.listMachineUpdates([b.installationId]))[0]).toMatchObject({
      orderedAt: null,
      orderedBy: null,
      orderedVersion: null,
      takenAt: null,
      state: null,
      note: null,
      reportedAt: null,
    });
    // Every session of the machine ended, the older and the newer; the
    // remover's own untouched. The rows stay, as the census tombstones.
    expect(await rig.store.hasLiveSession(b.installationId, rig.nowMs)).toBe(false);
    expect((await rig.store.getSession(b.session))!.expiresAt).toBe(rig.nowMs);
    expect((await rig.store.getSession(bNewer.session))!.expiresAt).toBe(rig.nowMs);
    expect((await beat(b)).status).toBe(401);
    expect((await beat(bNewer)).status).toBe(401);
    expect((await directory(a)).status).toBe(200);
    expect(await rig.store.countEnrolledInstallations()).toBe(2);
  });

  it("comes back by a sign-in, as the owner said: the SAME row active again with no name, and its heartbeat's displayName names it", async () => {
    const acct = await createAccount("alice");
    const a = await signInOk(await introduceDevice(), "alice");
    const b = await signInOk(await introduceDevice(), "alice");
    await rig.store.setAccountMachineLabel(acct.userId, b.installationId, "Office");
    const addedAt = (await rowOf(acct.userId, b.installationId))!.addedAt;
    expect((await remove(a, b.installationId)).status).toBe(200);

    rig.advance(60_000); // a fresh per-installation sign-in window
    const back = await signInOk(b, "alice");
    // One row, the one that was removed — active again. The sign-in copies
    // what the row holds, and the removal left it null: the old name is not
    // brought back, and the website shows none.
    const rows = await rig.store.listAccountMachines(acct.userId);
    expect(rows).toHaveLength(2);
    expect(await rowOf(acct.userId, b.installationId)).toMatchObject({ status: "active", label: null, addedAt });
    expect((await machinesOf(acct.cookie)).find((m) => m.installationId === b.installationId)!.label).toBeNull();

    // The machine's own name for itself, said in its heartbeat.
    expect((await beat(back, JSON.stringify({ displayName: "OFFICE-LAPTOP" }))).status).toBe(200);
    expect((await rowOf(acct.userId, b.installationId))!.label).toBe("OFFICE-LAPTOP");
  });

  it("answers the same 404 for every machine it may not remove — another account's, never bound, of the wrong shape, a caller with no binding — and a second removal is that 404", async () => {
    const acct = await createAccount("alice");
    const a = await signInOk(await introduceDevice(), "alice");
    const b = await signInOk(await introduceDevice(), "alice");
    const other = await createAccount("bob");
    const c = await signInOk(await introduceDevice(), "bob");
    // Enrolled, with a session, and bound to no account.
    const nobody = await enroll(rig, nextIp());

    // (The wrong shape has to be URL-safe: a space would be percents in the
    // request's pathname, and the signature — made over the unencoded path —
    // would fail first, which is the guard's own 401, not this route's.)
    for (const target of [c.installationId, nobody.installationId, "0OIl+/=0OIl+/="]) {
      const res = await remove(a, target);
      expect(res.status, target).toBe(404);
      expect(await errorCode(res), target).toBe("unknown_machine");
    }
    // The CALLER unbound: its signature and session are good, it is no one's machine.
    const unbound = await remove(nobody, b.installationId);
    expect(unbound.status).toBe(404);
    expect(await errorCode(unbound)).toBe("unknown_machine");

    // Nothing of the refused ones moved.
    expect(await rig.store.getActiveAccountForInstallation(c.installationId)).toEqual({ userId: other.userId });
    expect(await rig.store.hasLiveSession(c.installationId, rig.nowMs)).toBe(true);
    expect(await rig.store.getActiveAccountForInstallation(b.installationId)).toEqual({ userId: acct.userId });

    // A second removal of a removed machine: the same 404, and the row is
    // exactly as the first removal left it.
    expect((await remove(a, b.installationId)).status).toBe(200);
    const again = await remove(a, b.installationId);
    expect(again.status).toBe(404);
    expect(await errorCode(again)).toBe("unknown_machine");
    expect(await rowOf(acct.userId, b.installationId)).toMatchObject({ status: "revoked", label: null });
  });

  it("refuses a machine removing itself (400) — as the update order refuses a machine ordering itself — and nothing changes", async () => {
    await createAccount("alice");
    const a = await signInOk(await introduceDevice(), "alice");

    const res = await remove(a, a.installationId);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: { code: "invalid_body", message: "a machine does not remove itself", retryable: false },
    });
    expect(await rig.store.getActiveAccountForInstallation(a.installationId)).not.toBeNull();
    expect(await rig.store.hasLiveSession(a.installationId, rig.nowMs)).toBe(true);
  });

  it("is asked with a signed request, its session, and an empty body: none of those missing or altered removes anything", async () => {
    await createAccount("alice");
    const a = await signInOk(await introduceDevice(), "alice");
    const b = await signInOk(await introduceDevice(), "alice");
    const path = `/api/v1/account/machines/${b.installationId}/remove`;
    const params = { params: Promise.resolve({ installationId: b.installationId }) };

    const unsigned = await removeRoute.POST(jsonPost(path, {}), params);
    expect(unsigned.status).toBe(401);

    const tampered = await removeRoute.POST(
      signedRequest(a.keys, a.installationId, a.session, path, "{}", rig.ctx.now, { ip: nextIp(), tamperBodyDigest: true }),
      params,
    );
    expect(tampered.status).toBe(401);

    // Signed, and no session presented.
    const noSession = await removeRoute.POST(
      signedRequest(a.keys, a.installationId, "", path, "{}", rig.ctx.now, { ip: nextIp() }),
      params,
    );
    expect(noSession.status).toBe(401);

    // The body says nothing: a field of its own is refused, whole.
    for (const body of [{ reason: "x" }, { target: a.installationId }]) {
      const res = await remove(a, b.installationId, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(await errorCode(res), JSON.stringify(body)).toBe("invalid_body");
    }
    // The form a browser can be made to post: the content-type gate.
    const form = await removeRoute.POST(
      new Request(`http://tracker.local${path}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "x=1",
      }),
      params,
    );
    expect(form.status).toBe(400);

    expect(await rig.store.getActiveAccountForInstallation(b.installationId)).not.toBeNull();
    expect(await rig.store.hasLiveSession(b.installationId, rig.nowMs)).toBe(true);
  });

  // Twenty seconds, not the default five (review, 2026-12-27): this one does
  // ten real password hashes — eight sign-ins and two sign-ups — and ran
  // past five under a loaded suite.
  it(
    "lets an account lose three machines a minute, all its machines together; the fourth is 429 and removes nothing, another account is not held back, and the window rolls over with the clock",
    async () => {
      const acct = await createAccount("alice");
      const a = await signInOk(await introduceDevice(), "alice");
      const a2 = await signInOk(await introduceDevice(), "alice");
      const b = await signInOk(await introduceDevice(), "alice");
      const c = await signInOk(await introduceDevice(), "alice");
      const d = await signInOk(await introduceDevice(), "alice");
      const e = await signInOk(await introduceDevice(), "alice");
      for (const m of [b, c, d]) expect((await remove(a, m.installationId)).status).toBe(200);

      // The fourth, asked by the account's OTHER machine: the bucket is the
      // account's — the thing that would be emptied — not the caller's. The
      // refusal leaves a line.
      let fourth: Response | undefined;
      const logged = await loggedWhile(async () => {
        fourth = await remove(a2, e.installationId);
      });
      expect(fourth!.status).toBe(429);
      expect(await fourth!.json()).toEqual({ error: { code: "rate_limited", message: "rate limit exceeded", retryable: true } });
      expect(await rig.store.getActiveAccountForInstallation(e.installationId)).toEqual({ userId: acct.userId });
      expect(await rig.store.hasLiveSession(e.installationId, rig.nowMs)).toBe(true);
      expect(logged.lines).toHaveLength(1);
      expect(logged.lines[0]).toContain('"account_machine_remove_refused"');
      expect(logged.lines[0]).toContain('"reason":"rate_limited"');
      expect(logged.lines[0]).toContain(a2.installationId);
      expect(logged.lines[0]).toContain(e.installationId);
      expect(logged.lines[0]).not.toContain(a2.session);
      expect(logged.lines[0]).not.toContain(e.session);

      // Another account's removals are its own.
      await createAccount("bob");
      const p = await signInOk(await introduceDevice(), "bob");
      const q = await signInOk(await introduceDevice(), "bob");
      expect((await remove(p, q.installationId)).status).toBe(200);

      // The window rolls over with the clock.
      rig.advance(60_000);
      expect((await remove(a, e.installationId)).status).toBe(200);
    },
    20_000,
  );

  it("leaves the update order as it was: one machine still orders for another and never itself, and a removed machine is out of its reach", async () => {
    await createAccount("alice");
    const a = await signInOk(await introduceDevice(), "alice");
    const b = await signInOk(await introduceDevice(), "alice");
    const c = await signInOk(await introduceDevice(), "alice");
    expect((await order(a, b.installationId)).status).toBe(200);
    const self = await order(a, a.installationId);
    expect(self.status).toBe(400);
    expect(await errorCode(self)).toBe("invalid_body");

    expect((await remove(a, c.installationId)).status).toBe(200);
    const gone = await order(a, c.installationId);
    expect(gone.status).toBe(404);
    expect(await errorCode(gone)).toBe("unknown_machine");
    // b's order stands as it was: the removal of c touched c.
    expect((await rig.store.listMachineUpdates([b.installationId]))[0]!.orderedBy).toBe(a.installationId);
  });

  it("the store: a null label is stored as null — not the word \"null\" — and ending an installation's sessions happens only while its row is that account's active one, and touches no other machine", async () => {
    const acct = await createAccount("alice");
    const a = await signInOk(await introduceDevice(), "alice");
    const b = await signInOk(await introduceDevice(), "alice");
    await rig.store.setAccountMachineLabel(acct.userId, a.installationId, "Office");
    expect(await rig.store.setAccountMachineLabel(acct.userId, a.installationId, null)).toBe(true);
    const label = (await rowOf(acct.userId, a.installationId))!.label;
    expect(label).toBeNull();
    expect(typeof label).toBe("object");
    expect(await rig.store.setAccountMachineLabel(acct.userId, "1".repeat(40), null)).toBe(false);

    // a holds two sessions, one of them ended a moment ago; b holds one.
    rig.advance(60_000);
    const aNewer = await signInOk(a, "alice");
    const aNewerExpiry = (await rig.store.getSession(aNewer.session))!.expiresAt;
    const bExpiry = (await rig.store.getSession(b.session))!.expiresAt;
    await rig.store.expireSession(a.session, rig.nowMs - 1000);

    // Not this account's active row — another account's name for a machine
    // that is this one's: nothing ends.
    await rig.store.expireInstallationSessions("1".repeat(40), a.installationId, rig.nowMs);
    expect((await rig.store.getSession(aNewer.session))!.expiresAt).toBe(aNewerExpiry);

    // This account's active row: a's live sessions end, the ended one is not
    // moved, and b's stay.
    await rig.store.expireInstallationSessions(acct.userId, a.installationId, rig.nowMs);
    expect((await rig.store.getSession(a.session))!.expiresAt).toBe(rig.nowMs - 1000); // an ended session is not moved
    expect((await rig.store.getSession(aNewer.session))!.expiresAt).toBe(rig.nowMs);
    expect((await rig.store.getSession(b.session))!.expiresAt).toBe(bExpiry);
    expect(await rig.store.hasLiveSession(a.installationId, rig.nowMs)).toBe(false);
    expect(await rig.store.hasLiveSession(b.installationId, rig.nowMs)).toBe(true);

    // A revoked row vouches for nothing: with b's row revoked, the same call
    // ends no session of the machine.
    await rig.store.revokeAccountMachine(acct.userId, b.installationId);
    await rig.store.expireInstallationSessions(acct.userId, b.installationId, rig.nowMs);
    expect((await rig.store.getSession(b.session))!.expiresAt).toBe(bExpiry);
    expect(await rig.store.hasLiveSession(b.installationId, rig.nowMs)).toBe(true);
    // An ended session is never revived, and the rows stay as tombstones.
    expect(await rig.store.extendSession(aNewer.session, rig.nowMs, rig.nowMs + 1000)).toBe(false);
    expect(await rig.store.countEnrolledInstallations()).toBe(2);
  });

  it("a failure in the name step leaves the sessions ended and the row still the account's, writes one error line, and the owner can simply ask again", async () => {
    const acct = await createAccount("alice");
    const a = await signInOk(await introduceDevice(), "alice");
    const b = await signInOk(await introduceDevice(), "alice");
    await rig.store.setAccountMachineLabel(acct.userId, b.installationId, "Office");
    rig.advance(60_000);
    const bNewer = await signInOk(b, "alice");

    const nameWrite = vi.spyOn(rig.store, "setAccountMachineLabel").mockRejectedValue(new Error("the database went away"));
    let res: Response | undefined;
    const logged = await loggedWhile(async () => {
      res = await remove(a, b.installationId);
    });
    nameWrite.mockRestore();

    expect(res!.status).toBe(500);
    expect(await res!.json()).toEqual({ error: "removal-not-completed" });
    // The sessions went first: every one of the machine's is ended, so it is
    // nobody's until it signs in again.
    expect(await rig.store.hasLiveSession(b.installationId, rig.nowMs)).toBe(false);
    expect((await rig.store.getSession(b.session))!.expiresAt).toBe(rig.nowMs);
    expect((await rig.store.getSession(bNewer.session))!.expiresAt).toBe(rig.nowMs);
    // The row was not reached: still the account's, still named — so no
    // session outlives any binding.
    expect(await rowOf(acct.userId, b.installationId)).toMatchObject({ status: "active", label: "Office" });
    // One error line, ids only — not the error's text, no token — and no
    // line saying the machine was removed.
    expect(logged.errors).toHaveLength(1);
    expect(logged.errors[0]).toContain('"account_machine_remove_failed"');
    expect(logged.errors[0]).toContain(a.installationId);
    expect(logged.errors[0]).toContain(b.installationId);
    expect(logged.errors[0]).not.toContain("the database went away");
    for (const token of [a.session, b.session, bNewer.session]) expect(logged.errors[0]).not.toContain(token);
    expect(logged.lines.some((line) => line.includes('"account_machine_removed"'))).toBe(false);

    // Asked again, it goes through: the row revoked, unnamed.
    expect((await remove(a, b.installationId)).status).toBe(200);
    expect(await rowOf(acct.userId, b.installationId)).toMatchObject({ status: "revoked", label: null });
  });

  it("ends no session of the new account when the machine joins it between the reads and the writes", async () => {
    const alice = await createAccount("alice");
    const bob = await createAccount("bob");
    const a = await signInOk(await introduceDevice(), "alice");
    const b = await signInOk(await introduceDevice(), "alice");
    const oldExpiry = (await rig.store.getSession(b.session))!.expiresAt;

    // After the route's last read and before its first write, the machine
    // moves — the device sign-in's move, step by step: its row under alice
    // is revoked, it is bound to bob, and it holds a session that is bob's.
    const read = rig.store.getActiveAccountForInstallation.bind(rig.store);
    let reads = 0;
    let newSession = "";
    const between = vi.spyOn(rig.store, "getActiveAccountForInstallation").mockImplementation(async (installationId: string) => {
      const found = await read(installationId);
      reads += 1;
      if (reads === 2) {
        await rig.store.revokeAccountMachine(alice.userId, b.installationId);
        await rig.store.bindMachineToAccount({ userId: bob.userId, installationId: b.installationId, label: null, now: rig.nowMs });
        newSession = "e".repeat(64);
        await rig.store.createSession({ token: newSession, installationId: b.installationId, createdAt: rig.nowMs, expiresAt: rig.nowMs + 60_000 });
      }
      return found;
    });
    const res = await remove(a, b.installationId);
    between.mockRestore();

    // The condition is inside the write: alice's row is no longer active, so
    // not one session of the machine ended — bob's new one least of all.
    expect((await rig.store.getSession(newSession))!.expiresAt).toBe(rig.nowMs + 60_000);
    expect((await rig.store.getSession(b.session))!.expiresAt).toBe(oldExpiry);
    expect(await rig.store.getActiveAccountForInstallation(b.installationId)).toEqual({ userId: bob.userId });
    // revokeAccountMachine answers true for alice's revoked row too, so the
    // route ends 200, having ended nothing: from alice's side the machine is
    // out, which is the ask.
    expect(res.status).toBe(200);
  });

  it("leaves one line for each refusal — a wrong-shaped id, itself, another account's machine, a second removal — with ids only", async () => {
    await createAccount("alice");
    await createAccount("bob");
    const a = await signInOk(await introduceDevice(), "alice");
    const b = await signInOk(await introduceDevice(), "alice");
    const c = await signInOk(await introduceDevice(), "bob");

    let statuses: number[] = [];
    const logged = await loggedWhile(async () => {
      statuses = [
        (await remove(a, "0OIl+/=0OIl+/=")).status,
        (await remove(a, a.installationId)).status,
        (await remove(a, c.installationId)).status,
        (await remove(a, b.installationId)).status,
        (await remove(a, b.installationId)).status,
      ];
    });
    expect(statuses).toEqual([404, 400, 404, 200, 404]);

    // Four refusals and the one removal: a line each, in that order.
    const refusals = logged.lines.filter((line) => line.includes('"account_machine_remove_refused"'));
    expect(refusals.map((line) => /"reason":"([a-z_]+)"/.exec(line)![1])).toEqual(["shape", "itself", "other_account", "no_active_row"]);
    expect(logged.lines.filter((line) => line.includes('"account_machine_removed"'))).toHaveLength(1);
    expect(logged.errors).toEqual([]);
    // Ids only: no session token of the three machines, and the wrong-shaped
    // path segment — whatever a caller wrote — is not repeated into the log.
    for (const line of logged.lines) {
      for (const token of [a.session, b.session, c.session]) expect(line).not.toContain(token);
      expect(line).not.toContain("0OIl");
    }
    expect(refusals[0]).not.toContain("installationId");
    expect(refusals[1]).toContain(a.installationId);
    expect(refusals[2]).toContain(c.installationId);
    expect(refusals[3]).toContain(b.installationId);
  });
});

describe("the website's revoke ends the machine's sessions (release 0.21.0)", () => {
  it("so its next heartbeat is the guard's 401, and a sign-out after it signs in again DOES revoke — no session outlives the binding", async () => {
    const acct = await createAccount("alice");
    const device = await introduceDevice();
    const m = await signInOk(device, "alice");

    expect((await revokeOnWebsite(acct.cookie, m.installationId)).status).toBe(200);
    expect(await rig.store.hasLiveSession(m.installationId, rig.nowMs)).toBe(false);
    // Before this release the session outlived the revoke: the route's own
    // 404, answered to a machine that was still signed in.
    const after = await beat(m);
    expect(after.status).toBe(401);
    expect(await errorCode(after)).toBe("unauthorized");

    // It signs in again: ONE live session, not the old one and the new one.
    rig.advance(60_000);
    const again = await signInOk(device, "alice");
    expect(await rig.store.hasLiveSession(m.installationId, rig.nowMs)).toBe(true);
    expect((await signOut(again)).status).toBe(200);
    // The sign-out revokes: nothing else is live to hold the binding up.
    expect((await machinesOf(acct.cookie))[0]?.status).toBe("revoked");
  });

  it("a failure between the revoke's two writes answers 500 with one error line, and leaves no session outliving the row", async () => {
    const acct = await createAccount("alice");
    const m = await signInOk(await introduceDevice(), "alice");

    const rowWrite = vi.spyOn(rig.store, "revokeAccountMachine").mockRejectedValue(new Error("the database went away"));
    let res: Response | undefined;
    const logged = await loggedWhile(async () => {
      res = await revokeOnWebsite(acct.cookie, m.installationId);
    });
    rowWrite.mockRestore();

    expect(res!.status).toBe(500);
    expect(await res!.json()).toEqual({ error: "revoke-not-completed" });
    // The sessions went first, so the machine is signed out; its row, not
    // reached, is still the account's and still active.
    expect(await rig.store.hasLiveSession(m.installationId, rig.nowMs)).toBe(false);
    expect(await rowOf(acct.userId, m.installationId)).toMatchObject({ status: "active" });
    expect(logged.errors).toHaveLength(1);
    expect(logged.errors[0]).toContain('"account_machine_revoke_failed"');
    expect(logged.errors[0]).toContain(acct.userId);
    expect(logged.errors[0]).toContain(m.installationId);
    expect(logged.errors[0]).not.toContain("the database went away");
    expect(logged.errors[0]).not.toContain(m.session);
    expect(logged.lines.some((line) => line.includes('"account_machine_revoke"'))).toBe(false);

    // Asked again, it goes through.
    expect((await revokeOnWebsite(acct.cookie, m.installationId)).status).toBe(200);
    expect(await rowOf(acct.userId, m.installationId)).toMatchObject({ status: "revoked" });
  });

  it("answers 404 for a machine that is not this account's, and ends nothing", async () => {
    await createAccount("alice");
    const bob = await createAccount("bob");
    const a = await signInOk(await introduceDevice(), "alice");

    const refused = await revokeOnWebsite(bob.cookie, a.installationId);
    expect(refused.status).toBe(404);
    expect(await errorCode(refused)).toBe("unknown_machine");
    expect(await rig.store.hasLiveSession(a.installationId, rig.nowMs)).toBe(true);
    expect((await directory(a)).status).toBe(200);
  });

  it("made again for a machine that has since joined another account, leaves that account's sessions alone", async () => {
    const alice = await createAccount("alice");
    const bob = await createAccount("bob");
    const device = await introduceDevice();
    await signInOk(device, "alice");

    // alice revokes, and the machine signs in to bob's account.
    expect((await revokeOnWebsite(alice.cookie, device.installationId)).status).toBe(200);
    rig.advance(60_000);
    const nowBobs = await signInOk(device, "bob");
    expect((await directory(nowBobs)).status).toBe(200);

    // alice's revoke answers 200 again — her revoked row is hers — and is
    // nothing to bob: the machine is his now, and so are its sessions.
    const again = await revokeOnWebsite(alice.cookie, device.installationId);
    expect(again.status).toBe(200);
    expect(await rig.store.getActiveAccountForInstallation(device.installationId)).toEqual({ userId: bob.userId });
    expect(await rig.store.hasLiveSession(device.installationId, rig.nowMs)).toBe(true);
    expect((await directory(nowBobs)).status).toBe(200);
  });
});
