// Update orders between an account's machines (migration 0017, app repo
// ADR-026): POST /api/v1/account/machines/{target}/update — who may order
// (both machines active rows of ONE account, never itself; the same 404 for
// everything else, no existence oracle), what the heartbeat stores (the
// app's version; the machine's report on its order, only while one exists),
// what the directory shows (each machine's version and order, and the word
// that this server keeps orders), and the memory store's four statements.
// Same rig as tests/account-heartbeat.test.ts: real route handlers with
// Request objects against MemoryStore via makeRig.

import { beforeEach, describe, expect, it, vi } from "vitest";
import * as signupRoute from "@/app/api/v1/account/signup/route";
import * as directoryRoute from "@/app/api/v1/account/directory/route";
import * as heartbeatRoute from "@/app/api/v1/account/machines/[installationId]/heartbeat/route";
import * as updateRoute from "@/app/api/v1/account/machines/[installationId]/update/route";
import * as revokeRoute from "@/app/api/v1/account/machines/[installationId]/revoke/route";
import * as approveRoute from "@/app/api/v1/account/devices/approve/route";
import * as logoutRoute from "@/app/api/v1/auth/device/logout/route";
import * as deviceStart from "@/app/api/v1/auth/device/start/route";
import * as deviceComplete from "@/app/api/v1/auth/device/complete/route";
import * as claimConfirmRoute from "@/app/api/v1/auth/device/claim-confirm/route";
import type { KeyPair } from "@/lib/crypto";
import { keyPairIds, makeKeypair, makeRig, signedRequest } from "./helpers";

/** A room id: the app derives it from the room word (32 lowercase hex). */
const ROOM = "0123456789abcdef0123456789abcdef";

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

async function createAccount(userName: string): Promise<{ userId: string; token: string }> {
  const res = await signupRoute.POST(
    jsonPost(
      "/api/v1/account/signup",
      { userName, password: "Correct-Horse-Battery-42!", displayName: "Test User" },
      { "x-forwarded-for": nextIp() },
    ),
  );
  if (res.status !== 201) throw new Error(`signup failed: ${res.status} ${await res.text()}`);
  const body = (await res.json()) as { userId: string };
  const setCookie = res.headers.get("set-cookie") ?? "";
  const match = /msw_session=([0-9a-f]+)/.exec(setCookie);
  if (!match) throw new Error(`signup carried no session: ${setCookie}`);
  return { userId: body.userId, token: match[1]! };
}

/** Full device enrollment (start -> approve -> complete), keeping the
 *  pairing codes so the account claim can bind it. */
async function enrollMachine(): Promise<{
  keys: KeyPair;
  installationId: string;
  userCode: string;
  deviceCode: string;
  session: string;
}> {
  const keys = makeKeypair();
  const { installationId, pubKeyB58 } = keyPairIds(keys);
  const startRes = await deviceStart.POST(
    jsonPost("/api/v1/auth/device/start", { installationId, pubKey: pubKeyB58 }, { "x-forwarded-for": nextIp() }),
  );
  if (startRes.status !== 200) throw new Error(`device/start failed: ${startRes.status}`);
  const start = (await startRes.json()) as { deviceCode: string; userCode: string };
  await rig.store.approveDevice(start.deviceCode);
  const completeRes = await deviceComplete.POST(
    signedRequest(
      keys,
      installationId,
      "",
      "/api/v1/auth/device/complete",
      JSON.stringify({ deviceCode: start.deviceCode }),
      rig.ctx.now,
      { ip: nextIp() },
    ),
  );
  if (completeRes.status !== 200) throw new Error(`device/complete failed: ${completeRes.status}`);
  const session = (await completeRes.json()) as { token: string };
  return { keys, installationId, userCode: start.userCode, deviceCode: start.deviceCode, session: session.token };
}

type Enrolled = Awaited<ReturnType<typeof enrollMachine>>;

async function bind(acctToken: string, m: Enrolled): Promise<void> {
  const claim = await approveRoute.POST(
    jsonPost("/api/v1/account/devices/approve", { userCode: m.userCode }, { cookie: `msw_session=${acctToken}`, "x-forwarded-for": nextIp() }),
  );
  if (claim.status !== 202) throw new Error(`claim failed: ${claim.status}`);
  const confirm = await claimConfirmRoute.POST(
    signedRequest(
      m.keys,
      m.installationId,
      "",
      "/api/v1/auth/device/claim-confirm",
      JSON.stringify({ deviceCode: m.deviceCode, accept: true }),
      rig.ctx.now,
      { ip: nextIp() },
    ),
  );
  if (confirm.status !== 200) throw new Error(`claim-confirm failed: ${confirm.status}`);
}

/** A bound machine that said its room, so the directory lists it. */
async function boundInRoom(acctToken: string): Promise<Enrolled> {
  const m = await enrollMachine();
  await bind(acctToken, m);
  const joined = await beat(m, JSON.stringify({ roomId: ROOM }));
  if (joined.status !== 200) throw new Error(`heartbeat failed: ${joined.status} ${await joined.text()}`);
  return m;
}

async function beat(m: Enrolled, body = "{}"): Promise<Response> {
  const path = `/api/v1/account/machines/${m.installationId}/heartbeat`;
  return heartbeatRoute.POST(
    signedRequest(m.keys, m.installationId, m.session, path, body, rig.ctx.now),
    { params: Promise.resolve({ installationId: m.installationId }) },
  );
}

async function order(by: Enrolled, target: string, body: unknown = {}): Promise<Response> {
  const path = `/api/v1/account/machines/${target}/update`;
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return updateRoute.POST(
    signedRequest(by.keys, by.installationId, by.session, path, text, rig.ctx.now),
    { params: Promise.resolve({ installationId: target }) },
  );
}

interface DirectoryRow {
  installationId: string;
  appVersion: string | null;
  updateOrder: {
    orderedAt: string;
    orderedBy: string;
    version: string | null;
    takenAt: string | null;
    state: string | null;
    note: string | null;
    reportedAt: string | null;
  } | null;
}

async function directory(as: Enrolled): Promise<{ updateOrders: boolean; rows: Map<string, DirectoryRow> }> {
  const res = await directoryRoute.GET(
    signedRequest(as.keys, as.installationId, as.session, "/api/v1/account/directory", undefined, rig.ctx.now),
  );
  if (res.status !== 200) throw new Error(`directory failed: ${res.status} ${await res.text()}`);
  const body = (await res.json()) as { updateOrders?: boolean; machines: DirectoryRow[] };
  return { updateOrders: body.updateOrders === true, rows: new Map(body.machines.map((row) => [row.installationId, row])) };
}

async function errorCode(res: Response): Promise<string | undefined> {
  return ((await res.json()) as { error?: { code?: string } }).error?.code;
}

// ---------------------------------------------------------------------------

describe("an update order from one machine of an account for another", () => {
  it("is stored waiting, shown in the directory, taken and reported by the target's heartbeat, and waits again when ordered again", async () => {
    const acct = await createAccount("order-owner");
    const a = await boundInRoom(acct.token);
    const b = await boundInRoom(acct.token);

    // Before any order: the word that this server keeps them, each row with no version and no order.
    const before = await directory(a);
    expect(before.updateOrders).toBe(true);
    expect(before.rows.get(b.installationId)!.appVersion).toBeNull();
    expect(before.rows.get(b.installationId)!.updateOrder).toBeNull();
    expect(before.rows.get(a.installationId)!.updateOrder).toBeNull();

    rig.advance(1000);
    const res = await order(a, b.installationId, { version: "0.17.2" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ordered: true, target: b.installationId, orderedBy: a.installationId, version: "0.17.2" });

    // The store: waiting — taken at nothing yet, no word from the machine.
    const stored = (await rig.store.listMachineUpdates([b.installationId]))[0]!;
    expect(stored).toMatchObject({
      installationId: b.installationId,
      orderedAt: rig.nowMs,
      orderedBy: a.installationId,
      orderedVersion: "0.17.2",
      takenAt: null,
      state: null,
      note: null,
      reportedAt: null,
    });

    // The directory: the target's order is waiting; the ordering machine's own row has none.
    const waiting = (await directory(a)).rows.get(b.installationId)!;
    expect(waiting.updateOrder).toEqual({
      orderedAt: new Date(rig.nowMs).toISOString(),
      orderedBy: a.installationId,
      version: "0.17.2",
      takenAt: null,
      state: null,
      note: null,
      reportedAt: null,
    });
    expect((await directory(a)).rows.get(a.installationId)!.updateOrder).toBeNull();

    // The target's next heartbeats: its version, then its words on the order.
    rig.advance(30_000);
    expect((await beat(b, JSON.stringify({ appVersion: "0.17.1", update: { state: "taken" } }))).status).toBe(200);
    expect((await rig.store.listMachineUpdates([b.installationId]))[0]).toMatchObject({
      appVersion: "0.17.1",
      takenAt: rig.nowMs,
      state: "taken",
      note: null,
      reportedAt: rig.nowMs,
      orderedAt: rig.nowMs - 30_000,
    });
    const taken = (await directory(a)).rows.get(b.installationId)!;
    expect(taken.appVersion).toBe("0.17.1");
    expect(taken.updateOrder!.takenAt).toBe(new Date(rig.nowMs).toISOString());
    expect(taken.updateOrder!.state).toBe("taken");

    rig.advance(30_000);
    expect((await beat(b, JSON.stringify({ appVersion: "0.17.2", update: { state: "done", note: "0.17.2" } }))).status).toBe(200);
    const done = (await directory(a)).rows.get(b.installationId)!;
    expect(done.appVersion).toBe("0.17.2");
    expect(done.updateOrder).toMatchObject({ state: "done", note: "0.17.2", reportedAt: new Date(rig.nowMs).toISOString() });
    // "taken" is stamped once: the later words do not move it.
    expect(done.updateOrder!.takenAt).toBe(taken.updateOrder!.takenAt);

    // Ordered again: it waits again, from this moment.
    rig.advance(60_000);
    expect((await order(a, b.installationId)).status).toBe(200);
    const again = (await directory(a)).rows.get(b.installationId)!;
    expect(again.updateOrder).toMatchObject({
      orderedAt: new Date(rig.nowMs).toISOString(),
      orderedBy: a.installationId,
      version: null,
      takenAt: null,
      state: null,
      note: null,
      reportedAt: null,
    });
    expect(again.appVersion).toBe("0.17.2");
  });

  it("refuses a machine ordering itself (400), and answers the same 404 for every target it may not order for", async () => {
    const acct = await createAccount("order-who");
    const a = await boundInRoom(acct.token);
    const b = await boundInRoom(acct.token);
    const neverBound = await enrollMachine();

    const self = await order(a, a.installationId);
    expect(self.status).toBe(400);
    expect(await errorCode(self)).toBe("invalid_body");

    // Another account's machine.
    const other = await createAccount("order-other");
    const c = await boundInRoom(other.token);
    const cross = await order(a, c.installationId);
    expect(cross.status).toBe(404);
    expect(await errorCode(cross)).toBe("unknown_machine");

    // Enrolled but never bound to an account; and an id of the wrong shape.
    // (The wrong shape has to be URL-safe: a space would be percents in the
    // request's pathname, and the signature — made over the unencoded path —
    // would fail first, which is the guard's own 401, not this route's.)
    expect((await order(a, neverBound.installationId)).status).toBe(404);
    const shaped = await order(a, "0OIl+/=0OIl+/=");
    expect(shaped.status).toBe(404);
    expect(await errorCode(shaped)).toBe("unknown_machine");

    // The CALLER unbound: its signature and session are good, it is no one's machine.
    const nobody = await order(neverBound, b.installationId);
    expect(nobody.status).toBe(404);
    expect(await errorCode(nobody)).toBe("unknown_machine");

    // The target revoked after it was ordered: no new order for it — and
    // the one that was made went with the binding it was made under.
    expect((await order(a, b.installationId)).status).toBe(200);
    const revoke = await revokeRoute.POST(
      jsonPost(`/api/v1/account/machines/${b.installationId}/revoke`, {}, { cookie: `msw_session=${acct.token}` }),
      { params: Promise.resolve({ installationId: b.installationId }) },
    );
    expect(revoke.status).toBe(200);
    const revoked = await order(a, b.installationId);
    expect(revoked.status).toBe(404);
    expect(await errorCode(revoked)).toBe("unknown_machine");
    expect((await rig.store.listMachineUpdates([b.installationId]))[0]!.orderedAt).toBeNull();

    // Nothing was written for any of the refused ones: no row at all (a
    // row is made by a version or an order, and neither happened).
    expect(await rig.store.listMachineUpdates([c.installationId, neverBound.installationId, a.installationId])).toEqual([]);
  });

  it("is asked with a signed request and a plain body: no signature, a changed body, or a field that is not its own is refused", async () => {
    const acct = await createAccount("order-signed");
    const a = await boundInRoom(acct.token);
    const b = await boundInRoom(acct.token);
    const path = `/api/v1/account/machines/${b.installationId}/update`;

    const unsigned = await updateRoute.POST(jsonPost(path, { version: "0.17.2" }), {
      params: Promise.resolve({ installationId: b.installationId }),
    });
    expect(unsigned.status).toBe(401);

    const changed = await updateRoute.POST(
      signedRequest(a.keys, a.installationId, a.session, path, '{"version":"0.17.2"}', rig.ctx.now, { tamperBodyDigest: true }),
      { params: Promise.resolve({ installationId: b.installationId }) },
    );
    expect(changed.status).toBe(401);

    for (const body of [{ version: "seventeen" }, { version: "0.17.2.3.4.5" }, { version: 17 }, { version: "0.17.2", run: "x" }, { extra: true }]) {
      const res = await order(a, b.installationId, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(await errorCode(res), JSON.stringify(body)).toBe("invalid_body");
    }
    // The form-post a browser could be made to send: the content-type gate.
    const form = await updateRoute.POST(
      new Request(`http://tracker.local${path}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie: `msw_session=${acct.token}` },
        body: "version=0.17.2",
      }),
      { params: Promise.resolve({ installationId: b.installationId }) },
    );
    expect(form.status).toBeGreaterThanOrEqual(400);
    expect(form.status).toBeLessThan(500);
    expect((await rig.store.listMachineUpdates([b.installationId]))[0]?.orderedAt ?? null).toBeNull();
  });

  it("keeps a machine's version from its heartbeat, and its words on an order only while one exists", async () => {
    const acct = await createAccount("order-words");
    const a = await boundInRoom(acct.token);
    const b = await boundInRoom(acct.token);

    // A machine that updated by its own person's presses reports "done" with no order: nothing is made of it.
    expect((await beat(b, JSON.stringify({ appVersion: "0.17.2", update: { state: "done", note: "0.17.2" } }))).status).toBe(200);
    expect((await rig.store.listMachineUpdates([b.installationId]))[0]).toMatchObject({
      appVersion: "0.17.2",
      orderedAt: null,
      takenAt: null,
      state: null,
      note: null,
    });
    const row = (await directory(a)).rows.get(b.installationId)!;
    expect(row.appVersion).toBe("0.17.2");
    expect(row.updateOrder).toBeNull();

    // An order, then the machine's report: kept.
    expect((await order(a, b.installationId)).status).toBe(200);
    expect((await beat(b, JSON.stringify({ update: { state: "failed", note: "the download did not complete" } }))).status).toBe(200);
    const failed = (await directory(a)).rows.get(b.installationId)!;
    expect(failed.updateOrder).toMatchObject({ state: "failed", note: "the download did not complete", takenAt: null });
    expect(failed.appVersion).toBe("0.17.2");
  });

  it("hears a machine's words while its order is open, and none that would rewrite an answer", async () => {
    const acct = await createAccount("order-open");
    const a = await boundInRoom(acct.token);
    const b = await boundInRoom(acct.token);
    expect((await order(a, b.installationId)).status).toBe(200);

    // Open — no word yet, then taken, downloading, installing: each word is its last.
    for (const state of ["taken", "downloading", "installing", "done"]) {
      rig.advance(30_000);
      const note = state === "done" ? "0.17.2" : null;
      expect((await beat(b, JSON.stringify({ appVersion: "0.17.2", update: { state, note } }))).status, state).toBe(200);
      const shown = (await directory(a)).rows.get(b.installationId)!.updateOrder!;
      expect(shown.state, state).toBe(state);
      expect(shown.note, state).toBe(note);
    }
    const answeredAt = rig.nowMs;

    // Answered: the same report again is heard (one sent twice). Another word — or the same
    // one with another note, as the update a person starts by hand three hours later says —
    // changes nothing. The version is kept whatever became of the word.
    rig.advance(3 * 60 * 60 * 1000);
    expect((await beat(b, JSON.stringify({ appVersion: "0.18.0", update: { state: "done", note: "0.18.0" } }))).status).toBe(200);
    expect((await beat(b, JSON.stringify({ update: { state: "failed", note: "nope" } }))).status).toBe(200);
    const kept = (await directory(a)).rows.get(b.installationId)!;
    expect(kept.updateOrder).toMatchObject({ state: "done", note: "0.17.2", reportedAt: new Date(answeredAt).toISOString() });
    expect(kept.appVersion).toBe("0.18.0");

    rig.advance(1000);
    expect((await beat(b, JSON.stringify({ update: { state: "done", note: "0.17.2" } }))).status).toBe(200);
    expect((await directory(a)).rows.get(b.installationId)!.updateOrder).toMatchObject({
      state: "done",
      note: "0.17.2",
      reportedAt: new Date(rig.nowMs).toISOString(),
    });
  });

  it("refuses a heartbeat whose new fields are not what they should be — the whole heartbeat, as its strict schema does", async () => {
    const acct = await createAccount("order-shape");
    const b = await boundInRoom(acct.token);
    const bad = [
      { appVersion: "0.17.x" },
      { appVersion: 17 },
      { appVersion: "0.17.1.2.3.4" },
      { update: { state: "maybe" } },
      { update: { state: "done", note: "x".repeat(201) } },
      { update: { state: "done", extra: true } },
      { update: { state: "done", order: -1 } },
      { update: { state: "done", order: 1.5 } },
      { update: { state: "done", order: "1700000000000" } },
      { update: { state: "done" }, appVersion: "" },
    ];
    for (const body of bad) {
      const res = await beat(b, JSON.stringify({ roomId: ROOM, ...body }));
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(await errorCode(res), JSON.stringify(body)).toBe("invalid_body");
    }
    // A note may be null, a word may name its order or not, and the good shapes pass.
    for (const body of [
      { appVersion: "0.17" },
      { appVersion: "1.2.3.4", update: { state: "installing", note: null } },
      { update: { state: "done", order: 1_700_000_000_000 } },
      { update: { state: "done", order: null } },
    ]) {
      expect((await beat(b, JSON.stringify(body))).status, JSON.stringify(body)).toBe(200);
    }
  });

  it("still answers the directory, without orders — and without the word that it keeps them — when their rows cannot be read", async () => {
    const acct = await createAccount("order-unreadable");
    const a = await boundInRoom(acct.token);
    const b = await boundInRoom(acct.token);
    expect((await order(a, b.installationId)).status).toBe(200);
    const spy = vi.spyOn(rig.store, "listMachineUpdates").mockRejectedValue(new Error('relation "account_machine_updates" does not exist'));
    const listed = await directory(a);
    // No app sends the heartbeat fields that would be written to a table
    // that is not there.
    expect(listed.updateOrders).toBe(false);
    expect([...listed.rows.keys()].sort()).toEqual([a.installationId, b.installationId].sort());
    expect(listed.rows.get(b.installationId)!.updateOrder).toBeNull();
    expect(listed.rows.get(b.installationId)!.appVersion).toBeNull();
    spy.mockRestore();
    expect((await directory(a)).rows.get(b.installationId)!.updateOrder).not.toBeNull();
    expect((await directory(a)).updateOrders).toBe(true);
  });

  it("still answers a heartbeat when their rows cannot be written, and extends the session all the same", async () => {
    const acct = await createAccount("order-unwritable");
    const b = await boundInRoom(acct.token);
    vi.spyOn(rig.store, "setMachineAppVersion").mockRejectedValue(new Error('relation "account_machine_updates" does not exist'));
    vi.spyOn(rig.store, "reportMachineUpdate").mockRejectedValue(new Error('relation "account_machine_updates" does not exist'));
    const before = (await rig.store.getSession(b.session))!.expiresAt;
    rig.advance(30_000);
    const res = await beat(b, JSON.stringify({ appVersion: "0.17.2", update: { state: "done", note: "0.17.2" } }));
    expect(res.status).toBe(200);
    // A heartbeat refused here would end every session on the machine within a day.
    expect((await rig.store.getSession(b.session))!.expiresAt).toBeGreaterThan(before);
  });

  it("answers 503, not 500, when an order cannot be written", async () => {
    const acct = await createAccount("order-unwritable-order");
    const a = await boundInRoom(acct.token);
    const b = await boundInRoom(acct.token);
    vi.spyOn(rig.store, "orderMachineUpdate").mockRejectedValue(new Error('relation "account_machine_updates" does not exist'));
    const res = await order(a, b.installationId);
    expect(res.status).toBe(503);
    expect(await errorCode(res)).toBe("orders_unavailable");
  });

  it("an order made again inside the minute is refused, and nothing is written; from the minute on it is made", async () => {
    const acct = await createAccount("order-again");
    const a = await boundInRoom(acct.token);
    const b = await boundInRoom(acct.token);
    const c = await boundInRoom(acct.token);

    expect((await order(a, b.installationId, { version: "0.17.2" })).status).toBe(200);
    const firstAt = rig.nowMs;
    // The machine's word on the first order stands.
    rig.advance(10_000);
    expect((await beat(b, JSON.stringify({ update: { state: "failed", note: "the network is down" } }))).status).toBe(200);

    // Thirty seconds on: refused, and the first order is exactly as it was.
    rig.advance(20_000);
    const soon = await order(a, b.installationId, { version: "0.17.3" });
    expect(soon.status).toBe(429);
    expect(await errorCode(soon)).toBe("order_too_soon");
    expect((await rig.store.listMachineUpdates([b.installationId]))[0]).toMatchObject({
      orderedAt: firstAt,
      orderedVersion: "0.17.2",
      state: "failed",
      note: "the network is down",
    });
    // Another machine is not held back by it: the minute is per machine.
    expect((await order(a, c.installationId)).status).toBe(200);

    // Sixty seconds after the first, to the millisecond: made.
    rig.advance(30_000);
    expect(rig.nowMs - firstAt).toBe(60_000);
    expect((await order(a, b.installationId, { version: "0.17.3" })).status).toBe(200);
    expect((await directory(a)).rows.get(b.installationId)!.updateOrder).toMatchObject({
      orderedAt: new Date(rig.nowMs).toISOString(),
      version: "0.17.3",
      takenAt: null,
      state: null,
    });
  });

  it("an order goes with its machine's binding: signed out, revoked by the owner, every device ended, or bound anew", async () => {
    const acct = await createAccount("order-binding");
    const a = await boundInRoom(acct.token);
    const b = await boundInRoom(acct.token);
    const c = await boundInRoom(acct.token);
    const d = await boundInRoom(acct.token);
    expect((await beat(b, JSON.stringify({ appVersion: "0.17.1" }))).status).toBe(200);
    for (const m of [b, c, d]) expect((await order(a, m.installationId)).status).toBe(200);
    const noOrder = { orderedAt: null, orderedBy: null, orderedVersion: null, takenAt: null, state: null, note: null, reportedAt: null };

    // Signed out from b (the device logout route): its order goes; its version is its own, and stays.
    const logout = await logoutRoute.POST(
      signedRequest(b.keys, b.installationId, b.session, "/api/v1/auth/device/logout", "{}", rig.ctx.now),
    );
    expect(logout.status).toBe(200);
    expect((await rig.store.listMachineUpdates([b.installationId]))[0]).toMatchObject({ ...noOrder, appVersion: "0.17.1" });

    // Every device of the account ended (a password reset): c's order goes with them.
    expect(await rig.store.endAccountDevices(acct.userId, rig.nowMs)).toContain(c.installationId);
    expect((await rig.store.listMachineUpdates([c.installationId]))[0]).toMatchObject(noOrder);

    // d's binding made anew (it signs in again): the order made under the last one is not the new one's.
    expect(
      await rig.store.bindMachineToAccount({ userId: acct.userId, installationId: d.installationId, label: "D", now: rig.nowMs }),
    ).toBe("created");
    expect((await rig.store.listMachineUpdates([d.installationId]))[0]).toMatchObject(noOrder);
  });

  it("a word about an order that was made again is not laid on the new one", async () => {
    const acct = await createAccount("order-stamp");
    const a = await boundInRoom(acct.token);
    const b = await boundInRoom(acct.token);
    expect((await order(a, b.installationId)).status).toBe(200);
    const first = (await rig.store.listMachineUpdates([b.installationId]))[0]!.orderedAt!;

    // Made again a minute on. A word that still names the first order —
    // one already on its way when the second was made — is not laid on it.
    rig.advance(60_000);
    expect((await order(a, b.installationId)).status).toBe(200);
    const second = (await rig.store.listMachineUpdates([b.installationId]))[0]!.orderedAt!;
    expect(second).toBeGreaterThan(first);
    expect((await beat(b, JSON.stringify({ update: { state: "failed", note: "about the first one", order: first } }))).status).toBe(200);
    expect((await directory(a)).rows.get(b.installationId)!.updateOrder).toMatchObject({ orderedAt: new Date(second).toISOString(), state: null });

    // The word about the second is heard; so is one that names no order at
    // all (the app that came back after an install knows none).
    expect((await beat(b, JSON.stringify({ update: { state: "taken", order: second } }))).status).toBe(200);
    expect((await directory(a)).rows.get(b.installationId)!.updateOrder!.state).toBe("taken");
    rig.advance(30_000);
    expect((await beat(b, JSON.stringify({ update: { state: "done", note: "0.17.2" } }))).status).toBe(200);
    expect((await directory(a)).rows.get(b.installationId)!.updateOrder).toMatchObject({ state: "done", note: "0.17.2" });
  });
});
