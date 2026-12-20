// The hub's room routes answer a room only to a machine the account server
// knows to be IN that room (ADR-019 in the DeepMulti repo, 2026-11-30; the
// tracker's side is ADR-046). GET /api/hub/room/{roomId} and PUT /api/hub/room
// take a signed device request with a live session, and the caller's ACTIVE
// account row must hold that roomId — the room its heartbeat reported.
//
// WHY. A room id can be computed only by a machine of the account, so the
// ten-moves bound (migration 0014) is what keeps such a machine from trying
// room words one by one — and it bounds only the machine directory. The
// room lookup was public: about 120 tries a minute, each one "is this room
// live?", with no move at all.
//
// "Not your room" and "no such room" answer the same thing, status and body.
// The other hub routes (reg, lookup, inbox, presence) are not gated and are
// covered by tests/hub.test.ts. Same rig as tests/hub.test.ts and
// tests/account-directory.test.ts: real route handlers with Request objects,
// MemoryHubStore via setHubStore, MemoryStore via makeRig, and real Ed25519
// identities on both sides — the device key that signs the request, and the
// libp2p host key that signs the record.

import { createPrivateKey, randomBytes, sign as nodeSign } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as signupRoute from "@/app/api/v1/account/signup/route";
import * as revokeRoute from "@/app/api/v1/account/machines/[installationId]/revoke/route";
import * as machineHeartbeatRoute from "@/app/api/v1/account/machines/[installationId]/heartbeat/route";
import * as deviceStart from "@/app/api/v1/auth/device/start/route";
import * as loginRoute from "@/app/api/v1/auth/device/login/route";
import * as logoutRoute from "@/app/api/v1/auth/device/logout/route";
import * as roomRoute from "@/app/api/hub/room/route";
import * as roomGetRoute from "@/app/api/hub/room/[roomId]/route";
import type { KeyPair } from "@/lib/crypto";
import { base64UrlEncode, derivePeerId, publicKeyOf } from "@/lib/crypto";
import { MemoryHubStore, setHubStore } from "@/lib/hub-store";
import type { HubRoomHost } from "@/lib/hub-schemas";
import { enroll, keyPairIds, makeKeypair, makeRig, signedRequest, type Enrollment } from "./helpers";

let rig: ReturnType<typeof makeRig>;
let hub: MemoryHubStore;
let ipCounter = 1;

beforeEach(() => {
  rig = makeRig({ accountSignupOpen: true });
  hub = new MemoryHubStore(rig.ctx.now);
  setHubStore(hub);
  ipCounter = 1;
});
afterEach(() => {
  setHubStore(null);
});

const nextIp = () => `198.51.100.${(ipCounter++ % 250) + 1}`;

/** Room ids: what the app derives from a room word (32 lowercase hex). */
const ROOM_X = "0123456789abcdef0123456789abcdef";
const ROOM_Y = "c3".repeat(16);
/** A room nobody ever hosts in a test: its answer is the reference. */
const ROOM_UNHOSTED = "d4".repeat(16);

/** What an unknown room has always answered — and what "not your room"
 *  answers now: the same status, the same body, nothing to tell apart. */
const NO_HOST_RECORD = {
  status: 404,
  body: { error: { code: "unknown_request", message: "no host record", retryable: false } },
};

// ---------------------------------------------------------------------------
// Real Ed25519 identities + independent canonical signing (mirrors hub.rs)

interface HubIdentity {
  seed: Uint8Array;
  peerId: string;
  pubB64: string; // URL-safe base64 (no padding) of the libp2p PublicKey protobuf
}

function makeIdentity(): HubIdentity {
  const seed = new Uint8Array(randomBytes(32));
  const pub = publicKeyOf(seed);
  // libp2p PublicKey protobuf: 0x08 0x01 (Type=Ed25519), 0x12 0x20 (Data, len 32).
  const protobuf = new Uint8Array(36);
  protobuf[0] = 0x08;
  protobuf[1] = 0x01;
  protobuf[2] = 0x12;
  protobuf[3] = 0x20;
  protobuf.set(pub, 4);
  return { seed, peerId: derivePeerId(pub), pubB64: base64UrlEncode(protobuf) };
}

const ID_A = makeIdentity();
const ID_B = makeIdentity();

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

/** Ed25519 sign via node:crypto (PKCS8 wrap of the 32-byte seed), URL-safe b64. */
function signHub(msg: Uint8Array, seed: Uint8Array): string {
  const pkcs8 = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(seed)]);
  const key = createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" });
  return base64UrlEncode(new Uint8Array(nodeSign(null, Buffer.from(msg), key)));
}

function roomRecord(id: HubIdentity, roomId: string, fields: Partial<HubRoomHost> = {}): HubRoomHost {
  const room_id = fields.room_id ?? roomId;
  const host_peer_id = fields.host_peer_id ?? id.peerId;
  const host_public_key_b64 = fields.host_public_key_b64 ?? id.pubB64;
  const ts_ms = fields.ts_ms ?? rig.ctx.now();
  const sig_b64 = fields.sig_b64 ?? signHub(enc(`OH1-room|${room_id}|${host_peer_id}|${host_public_key_b64}|${ts_ms}`), id.seed);
  return { room_id, host_peer_id, host_public_key_b64, ts_ms, sig_b64 };
}

// ---------------------------------------------------------------------------
// Account + device: a machine that signed in and reported a room

const PASSWORD = "Correct-Horse-Battery-42!";

interface Account {
  userId: string;
  cookie: string;
}

async function createAccount(userName: string): Promise<Account> {
  const res = await signupRoute.POST(
    new Request("http://tracker.local/api/v1/account/signup", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": nextIp() },
      body: JSON.stringify({ userName, password: PASSWORD, displayName: "Test User" }),
    }),
  );
  if (res.status !== 201) throw new Error(`signup failed: ${res.status} ${await res.text()}`);
  const body = (await res.json()) as { userId: string };
  const setCookie = res.headers.get("set-cookie") ?? "";
  const token = /msw_session=([0-9a-f]+)/.exec(setCookie)?.[1];
  if (!token) throw new Error(`signup set no session cookie: ${setCookie}`);
  return { userId: body.userId, cookie: `msw_session=${token}` };
}

interface Device {
  keys: KeyPair;
  installationId: string;
}

interface SignedIn extends Device {
  session: string;
}

/** Introduce a device: /auth/device/start registers its public key, which
 *  the sign-in envelope is verified against. */
async function introduceDevice(): Promise<Device> {
  const keys = makeKeypair();
  const { installationId, pubKeyB58 } = keyPairIds(keys);
  const res = await deviceStart.POST(
    new Request("http://tracker.local/api/v1/auth/device/start", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": nextIp() },
      body: JSON.stringify({ installationId, pubKey: pubKeyB58 }),
    }),
  );
  if (res.status !== 200) throw new Error(`device/start failed: ${res.status} ${await res.text()}`);
  return { keys, installationId };
}

async function signInOk(device: Device, userName: string): Promise<SignedIn> {
  const res = await loginRoute.POST(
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
  if (res.status !== 200) throw new Error(`login failed: ${res.status} ${await res.text()}`);
  return { ...device, session: ((await res.json()) as { token: string }).token };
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

/** A machine of `userName`'s account that signed in and heartbeated `room`. */
async function machineInRoom(userName: string, room: string): Promise<SignedIn> {
  const m = await signInOk(await introduceDevice(), userName);
  const res = await beat(m, JSON.stringify({ roomId: room }));
  if (res.status !== 200) throw new Error(`heartbeat failed: ${res.status} ${await res.text()}`);
  return m;
}

// ---------------------------------------------------------------------------
// The room routes, as the app calls them (hub.rs lookup_room / register_room)

/** The app's signed GET of a room's host record. The path is the URL path. */
function signedRoomGet(m: Pick<Enrollment, "keys" | "installationId" | "session">, roomId: string): Request {
  return signedRequest(m.keys, m.installationId, m.session, `/api/hub/room/${roomId}`, undefined, rig.ctx.now, {
    ip: nextIp(),
  });
}

function roomGet(m: Pick<Enrollment, "keys" | "installationId" | "session">, roomId: string): Promise<Response> {
  return roomGetRoute.GET(signedRoomGet(m, roomId), { params: Promise.resolve({ roomId }) });
}

/** The app's signed PUT of a host record; the body is the exact bytes signed. */
function roomPut(m: Pick<Enrollment, "keys" | "installationId" | "session">, record: HubRoomHost): Promise<Response> {
  return roomRoute.PUT(
    signedRequest(m.keys, m.installationId, m.session, "/api/hub/room", JSON.stringify(record), rig.ctx.now, {
      method: "PUT",
      ip: nextIp(),
    }),
  );
}

/** A request with no envelope and no session — what the routes took before. */
function plainRequest(method: string, path: string, body?: unknown): Request {
  const headers: Record<string, string> = { "x-forwarded-for": nextIp() };
  if (body !== undefined) headers["content-type"] = "application/json";
  return new Request(`http://tracker.local${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const roomGetPath = (roomId: string) => `/api/hub/room/${roomId}`;

async function answer(res: Response): Promise<{ status: number; body: unknown }> {
  return { status: res.status, body: JSON.parse(await res.text()) };
}

const errCode = async (res: Response) => ((await res.json()) as { error: { code: string } }).error.code;

// ---------------------------------------------------------------------------

describe("hub room routes: the gate", () => {
  it("a machine whose row is in room X gets X's record and may claim hosting for it", async () => {
    await createAccount("gate-owner");
    const host = await machineInRoom("gate-owner", ROOM_X);
    const claim = roomRecord(ID_A, ROOM_X);

    // Nobody hosts yet: the machine's own lookup says so...
    expect(await answer(await roomGet(host, ROOM_X))).toEqual(NO_HOST_RECORD);
    // ... it claims hosting...
    const put = await roomPut(host, claim);
    expect(put.status).toBe(200);
    expect(await put.json()).toEqual({ ok: true });
    // ... and its lookup returns the stored record verbatim.
    const got = await roomGet(host, ROOM_X);
    expect(got.status).toBe(200);
    expect(await got.json()).toEqual(claim);
  });

  it("SECURITY: the same machine asking for another room gets 404 no host record — the same status and body as an unknown room", async () => {
    await createAccount("gate-foreign");
    const inX = await machineInRoom("gate-foreign", ROOM_X);
    const inY = await machineInRoom("gate-foreign", ROOM_Y);
    // Room Y is live, hosted by this account's other machine.
    const hosted = roomRecord(ID_B, ROOM_Y);
    expect((await roomPut(inY, hosted)).status).toBe(200);

    // The machine in X asks for Y — a room id it can compute, a room that IS
    // live — and for a room nobody ever hosted.
    const notYours = await answer(await roomGet(inX, ROOM_Y));
    const nobody = await answer(await roomGet(inX, ROOM_UNHOSTED));
    expect(notYours).toEqual(NO_HOST_RECORD);
    expect(notYours).toEqual(nobody);
    // The machine that IS in Y still gets the record: the gate answered.
    expect(await (await roomGet(inY, ROOM_Y)).json()).toEqual(hosted);

    // Claiming hosting for Y is refused the same way, and Y is untouched.
    expect(await answer(await roomPut(inX, roomRecord(ID_A, ROOM_Y)))).toEqual(NO_HOST_RECORD);
    expect(await hub.getRoom(ROOM_Y)).toEqual(hosted);
  });

  it("an unsigned GET gets 401 — and no record", async () => {
    await createAccount("gate-unsigned-get");
    const host = await machineInRoom("gate-unsigned-get", ROOM_X);
    expect((await roomPut(host, roomRecord(ID_A, ROOM_X))).status).toBe(200); // the room IS hosted

    const res = await roomGetRoute.GET(plainRequest("GET", roomGetPath(ROOM_X)), { params: Promise.resolve({ roomId: ROOM_X }) });
    expect(res.status).toBe(401);
    expect(await errCode(res)).toBe("unsigned_request");
  });

  it("an unsigned PUT gets 401 — and nothing is stored", async () => {
    await createAccount("gate-unsigned-put");
    await machineInRoom("gate-unsigned-put", ROOM_X); // a machine IS in the room

    const res = await roomRoute.PUT(plainRequest("PUT", "/api/hub/room", roomRecord(ID_A, ROOM_X)));
    expect(res.status).toBe(401);
    expect(await errCode(res)).toBe("unsigned_request");
    expect(await hub.getRoom(ROOM_X)).toBeNull();
  });

  it("a machine in no room gets 404 for any id — hosted or not", async () => {
    await createAccount("gate-no-room");
    const host = await machineInRoom("gate-no-room", ROOM_X);
    const hosted = roomRecord(ID_A, ROOM_X);
    expect((await roomPut(host, hosted)).status).toBe(200);

    // Signed in, and it never reported a room.
    const roomless = await signInOk(await introduceDevice(), "gate-no-room");
    expect((await beat(roomless)).status).toBe(200);
    expect(await answer(await roomGet(roomless, ROOM_X))).toEqual(NO_HOST_RECORD);
    expect(await answer(await roomGet(roomless, ROOM_UNHOSTED))).toEqual(NO_HOST_RECORD);
    expect(await answer(await roomPut(roomless, roomRecord(ID_B, ROOM_X)))).toEqual(NO_HOST_RECORD);
    expect(await hub.getRoom(ROOM_X)).toEqual(hosted);

    // The host leaves (a present null is always taken): its own door closes
    // at once.
    expect((await beat(host, JSON.stringify({ roomId: null }))).status).toBe(200);
    expect(await answer(await roomGet(host, ROOM_X))).toEqual(NO_HOST_RECORD);
  });

  it("SECURITY: a revoked machine gets 404 while its session is still live; signed out, the guard's own 401 — no record either way", async () => {
    const acct = await createAccount("gate-revoked");
    const revoked = await machineInRoom("gate-revoked", ROOM_X);
    const hosted = roomRecord(ID_A, ROOM_X);
    expect((await roomPut(revoked, hosted)).status).toBe(200);

    // Revoked on the website: the row is no longer active, and the device
    // session outlives it.
    const revoke = await revokeRoute.POST(
      new Request(`http://tracker.local/api/v1/account/machines/${revoked.installationId}/revoke`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie: acct.cookie, "x-forwarded-for": nextIp() },
      }),
      { params: Promise.resolve({ installationId: revoked.installationId }) },
    );
    expect(revoke.status).toBe(200);
    expect(await answer(await roomGet(revoked, ROOM_X))).toEqual(NO_HOST_RECORD);
    expect(await answer(await roomPut(revoked, roomRecord(ID_A, ROOM_X)))).toEqual(NO_HOST_RECORD);
    expect(await hub.getRoom(ROOM_X)).toEqual(hosted);

    // Signed out: the binding is revoked AND the session ended, so the
    // envelope guard refuses before any room is looked at.
    const signedOut = await machineInRoom("gate-revoked", ROOM_X);
    const logout = await logoutRoute.POST(
      signedRequest(signedOut.keys, signedOut.installationId, signedOut.session, "/api/v1/auth/device/logout", "{}", rig.ctx.now, {
        ip: nextIp(),
      }),
    );
    expect(logout.status).toBe(200);
    const refused = await roomGet(signedOut, ROOM_X);
    expect(refused.status).toBe(401);
    expect(await errCode(refused)).toBe("unauthorized");
  });

  it("the founder flow works end to end: nobody hosts, the first machine's claim is taken, the second machine reads its record", async () => {
    await createAccount("gate-founder");
    const founder = await machineInRoom("gate-founder", ROOM_X);
    // No record yet: the lookup says so, with the answer any unknown room gets.
    expect(await answer(await roomGet(founder, ROOM_X))).toEqual(NO_HOST_RECORD);
    const claim = roomRecord(ID_A, ROOM_X);
    const put = await roomPut(founder, claim);
    expect(put.status).toBe(200);

    // A second machine joins the same room: it reads the founder's record.
    const joiner = await machineInRoom("gate-founder", ROOM_X);
    const got = await roomGet(joiner, ROOM_X);
    expect(got.status).toBe(200);
    expect(await got.json()).toEqual(claim);
  });

  it("a machine that was never bound to an account gets the same 404", async () => {
    await createAccount("gate-unbound");
    const host = await machineInRoom("gate-unbound", ROOM_X);
    const hosted = roomRecord(ID_A, ROOM_X);
    expect((await roomPut(host, hosted)).status).toBe(200);

    // Enrolled — it holds a device session — and bound to nobody.
    const stranger = await enroll(rig);
    expect(await answer(await roomGet(stranger, ROOM_X))).toEqual(NO_HOST_RECORD);
    expect(await answer(await roomPut(stranger, roomRecord(ID_B, ROOM_X)))).toEqual(NO_HOST_RECORD);
    expect(await hub.getRoom(ROOM_X)).toEqual(hosted);
  });

  it("SECURITY: the room id is inside the signed path — an envelope signed for one room does not open another", async () => {
    await createAccount("gate-path");
    const inX = await machineInRoom("gate-path", ROOM_X);
    const inY = await machineInRoom("gate-path", ROOM_Y);
    expect((await roomPut(inY, roomRecord(ID_B, ROOM_Y))).status).toBe(200);

    // Signed for the path of X, its own room...
    const forX = signedRoomGet(inX, ROOM_X);
    // ... and sent to the path of Y: the signature does not cover it.
    const res = await roomGetRoute.GET(new Request(`http://tracker.local${roomGetPath(ROOM_Y)}`, { method: "GET", headers: forX.headers }), {
      params: Promise.resolve({ roomId: ROOM_Y }),
    });
    expect(res.status).toBe(401);
    expect(await errCode(res)).toBe("unauthorized");
  });

  it("a signed request that carries no session is the guard's 401", async () => {
    await createAccount("gate-no-session");
    const host = await machineInRoom("gate-no-session", ROOM_X);
    expect((await roomPut(host, roomRecord(ID_A, ROOM_X))).status).toBe(200);

    const res = await roomGetRoute.GET(
      signedRequest(host.keys, host.installationId, "", roomGetPath(ROOM_X), undefined, rig.ctx.now, { ip: nextIp() }),
      { params: Promise.resolve({ roomId: ROOM_X }) },
    );
    expect(res.status).toBe(401);
    expect(await errCode(res)).toBe("unauthorized");
  });
});

// ---------------------------------------------------------------------------
// Inside the room, the routes are what they were (tests/hub.test.ts, "hub
// room NX election" — the same checks, now behind the gate).

describe("hub room routes: inside the room, nothing else changed", () => {
  it("SECURITY: a forged host signature -> 403 and never stored; a key that does not derive the host id -> 403", async () => {
    await createAccount("inside-forge");
    const host = await machineInRoom("inside-forge", ROOM_X);

    const forged = await roomPut(host, roomRecord(ID_A, ROOM_X, { sig_b64: signHub(enc("not-the-room-preimage"), ID_A.seed) }));
    expect(forged.status).toBe(403);
    expect(await errCode(forged)).toBe("forbidden");
    expect(await hub.getRoom(ROOM_X)).toBeNull();

    // A's key signing a claim that names B as host (a hijack/refresh attempt).
    const mismatch = await roomPut(host, roomRecord(ID_A, ROOM_X, { host_peer_id: ID_B.peerId }));
    expect(mismatch.status).toBe(403);
    expect(await errCode(mismatch)).toBe("forbidden");
  });

  it("a stale ts_ms -> 400 stale_timestamp; a body that is no room record -> 400 invalid_body", async () => {
    await createAccount("inside-shape");
    const host = await machineInRoom("inside-shape", ROOM_X);

    const stale = await roomPut(host, roomRecord(ID_A, ROOM_X, { ts_ms: rig.ctx.now() - 11 * 60_000 }));
    expect(stale.status).toBe(400);
    expect(await errCode(stale)).toBe("stale_timestamp");

    // An unknown key is refused by the strict schema (content-blind).
    const withUnknownKey = { ...roomRecord(ID_A, ROOM_X), messages: [] };
    const unknownKey = await roomPut(host, withUnknownKey);
    expect(unknownKey.status).toBe(400);
    expect(await errCode(unknownKey)).toBe("invalid_body");

    // A malformed id in the path keeps its 400: it is nobody's room.
    const bad = await roomGet(host, "nothex");
    expect(bad.status).toBe(400);
    expect(await errCode(bad)).toBe("invalid_body");
    expect(await hub.getRoom(ROOM_X)).toBeNull();
  });

  it("first writer wins: a second machine of the room gets 409 and reads the winner; the current host may refresh", async () => {
    await createAccount("inside-election");
    const first = await machineInRoom("inside-election", ROOM_X);
    const second = await machineInRoom("inside-election", ROOM_X);

    const a = roomRecord(ID_A, ROOM_X);
    expect((await roomPut(first, a)).status).toBe(200);
    const lost = await roomPut(second, roomRecord(ID_B, ROOM_X));
    expect(lost.status).toBe(409);
    expect(await errCode(lost)).toBe("already_claimed");
    // The loser reads the winner's record, every field unchanged.
    const got = await roomGet(second, ROOM_X);
    expect(got.status).toBe(200);
    expect(await got.json()).toEqual(a);

    // Hosts retry every ~120 s while records live 300 s: the same host id and
    // key may refresh.
    rig.advance(120_000);
    const refreshed = roomRecord(ID_A, ROOM_X);
    expect((await roomPut(first, refreshed)).status).toBe(200);
    expect(await (await roomGet(second, ROOM_X)).json()).toEqual(refreshed);
  });

  it("a new host may claim after the record's TTL lapses", async () => {
    await createAccount("inside-ttl");
    const first = await machineInRoom("inside-ttl", ROOM_X);
    const second = await machineInRoom("inside-ttl", ROOM_X);
    expect((await roomPut(first, roomRecord(ID_A, ROOM_X))).status).toBe(200);

    rig.advance(301_000);
    // The record is gone: the room answers as one nobody hosts.
    expect(await answer(await roomGet(first, ROOM_X))).toEqual(NO_HOST_RECORD);
    expect((await roomPut(second, roomRecord(ID_B, ROOM_X))).status).toBe(200);
  });
});
