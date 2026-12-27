// The server side of the browser client (migration 0018): a browser signed
// into the website registers its chat identity on its SESSION
// (POST /api/v1/account/browser/register), asks for what it needs to take
// part in its account's room (GET /api/v1/account/browser/session), and the
// machines of the room read the identity off their directory — as they read
// a machine's chat identity (0015). The registration is no machine and lives
// exactly as long as the session.
//
// Same rig as tests/hub-room-gate.test.ts: real route handlers with Request
// objects, MemoryStore via makeRig, MemoryHubStore via setHubStore, and real
// Ed25519 identities on every side — the device key that signs a machine's
// requests, the libp2p host key that signs a room record, and the chat key a
// browser proves with. The proofs are signed INDEPENDENTLY of the server's
// canonicalizer (node:crypto over the text written out here), so a
// verify-path bug cannot hide behind a shared helper.

import { createPrivateKey, randomBytes, sign as nodeSign } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as signupRoute from "@/app/api/v1/account/signup/route";
import * as loginRoute from "@/app/api/v1/account/login/route";
import * as logoutRoute from "@/app/api/v1/account/logout/route";
import * as meRoute from "@/app/api/v1/account/me/route";
import * as machinesRoute from "@/app/api/v1/account/machines/route";
import * as revokeAllRoute from "@/app/api/v1/account/sessions/revoke-all/route";
import * as revokeRoute from "@/app/api/v1/account/machines/[installationId]/revoke/route";
import * as resetRoute from "@/app/api/v1/admin/account/reset-password/route";
import * as registerRoute from "@/app/api/v1/account/browser/register/route";
import * as sessionRoute from "@/app/api/v1/account/browser/session/route";
import * as directoryRoute from "@/app/api/v1/account/directory/route";
import * as machineHeartbeatRoute from "@/app/api/v1/account/machines/[installationId]/heartbeat/route";
import * as deviceStart from "@/app/api/v1/auth/device/start/route";
import * as deviceLoginRoute from "@/app/api/v1/auth/device/login/route";
import type { KeyPair } from "@/lib/crypto";
import { base64UrlEncode, derivePeerId, publicKeyOf, randomToken } from "@/lib/crypto";
import { browserIdentityVerified } from "@/lib/hub-crypto";
import { MemoryHubStore, setHubStore } from "@/lib/hub-store";
import type { HubRoomHost } from "@/lib/hub-schemas";
import { BROWSER_PROOF_FRESHNESS_MS, BROWSER_SEEN_STAMP_MS, USER_SESSION_TTL_MS } from "@/lib/constants";
import { DEFAULT_RATE_LIMITS } from "@/lib/ratelimit";
import { browserSeenStampIsDue } from "@/lib/store";
import { keyPairIds, makeKeypair, makeRig, signedRequest } from "./helpers";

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
  vi.restoreAllMocks();
});

const nextIp = () => `198.51.100.${(ipCounter++ % 250) + 1}`;

const PASSWORD = "Correct-Horse-Battery-42!";
/** Room ids: what the app derives from the room word (32 lowercase hex). */
const ROOM_A = "a1".repeat(16);
const ROOM_B = "b2".repeat(16);
/** A room no computer of any test account is ever in. */
const ROOM_EMPTY = "d4".repeat(16);
/** A libp2p Ed25519 peer id: 52 base58 characters. */
const peer = (letter: string) => `12D3KooW${letter.repeat(44)}`;

function jsonPost(path: string, body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`http://tracker.local${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

async function errorCode(res: Response): Promise<string | undefined> {
  return ((await res.json()) as { error?: { code?: string } }).error?.code;
}

/** Every string in a value, at any depth — the values, not the keys. */
function stringsOf(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(stringsOf);
  if (value !== null && typeof value === "object") return Object.values(value).flatMap(stringsOf);
  return [];
}

// ---------------------------------------------------------------------------
// Real Ed25519 identities + independent signing (mirrors hub.test.ts)

/** A libp2p Ed25519 identity: the chat key a browser (or a room host) holds. */
interface Identity {
  seed: Uint8Array;
  peerId: string;
  /** URL-safe base64 (no padding) of the 36-byte libp2p PublicKey protobuf. */
  pubB64: string;
}

function makeIdentity(): Identity {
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

/** Ed25519 sign via node:crypto (PKCS8 wrap of the 32-byte seed), URL-safe b64. */
function signText(text: string, seed: Uint8Array): string {
  const pkcs8 = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(seed)]);
  const key = createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" });
  return base64UrlEncode(new Uint8Array(nodeSign(null, Buffer.from(text, "utf8"), key)));
}

/** A browser's ownership proof, as the browser client signs it. */
const proofText = (peerId: string, roomId: string, tsMs: number) =>
  `DeepMulti-browser-own-v1|${peerId}|${roomId}|${tsMs}`;

interface Registration {
  peerId: string;
  publicKeyB64: string;
  name: string;
  roomId: string;
  tsMs: number;
  sigB64: string;
}

/** A registration body for `key` in `roomId`: a valid proof unless a field
 *  is overridden. `tsMs` is the moment the proof is FOR — signed and said.
 *  `signed` changes what the PROOF is over, leaving the body honest; every
 *  other override changes the body, leaving the proof as it was. */
function registration(
  key: Identity,
  roomId: string,
  opts: { signed?: Partial<Registration> } & Partial<Registration> = {},
): Registration {
  const { signed, tsMs, ...fields } = opts;
  const at = tsMs ?? rig.ctx.now();
  const honest: Registration = {
    peerId: key.peerId,
    publicKeyB64: key.pubB64,
    name: "Alice's browser",
    roomId,
    tsMs: at,
    sigB64: "",
  };
  const signedText = proofText(signed?.peerId ?? honest.peerId, signed?.roomId ?? honest.roomId, signed?.tsMs ?? at);
  return { ...honest, sigB64: signText(signedText, key.seed), ...fields };
}

// ---------------------------------------------------------------------------
// Accounts, website sessions, machines

interface Account {
  userId: string;
  userName: string;
  token: string;
  cookie: string;
}

function tokenOf(res: Response): string {
  const token = /msw_session=([0-9a-f]+)/.exec(res.headers.get("set-cookie") ?? "")?.[1];
  if (!token) throw new Error(`no session cookie: ${res.headers.get("set-cookie")}`);
  return token;
}

async function createAccount(userName: string): Promise<Account> {
  const res = await signupRoute.POST(
    jsonPost("/api/v1/account/signup", { userName, password: PASSWORD, displayName: "Test User" }, { "x-forwarded-for": nextIp() }),
  );
  if (res.status !== 201) throw new Error(`signup failed: ${res.status} ${await res.text()}`);
  const token = tokenOf(res);
  return {
    userId: ((await res.json()) as { userId: string }).userId,
    userName: userName.toLowerCase(),
    token,
    cookie: `msw_session=${token}`,
  };
}

/** A second website session of the same account (the website's login): its token. */
async function anotherSession(acct: Account): Promise<string> {
  const res = await loginRoute.POST(
    jsonPost("/api/v1/account/login", { userName: acct.userName, password: PASSWORD }, { "x-forwarded-for": nextIp() }),
  );
  if (res.status !== 200) throw new Error(`login failed: ${res.status} ${await res.text()}`);
  return tokenOf(res);
}

/** More website sessions of the account, minted through the store (no
 *  password check to pay for): a session may try to register six times a
 *  minute, and a table of refusals needs more attempts than that. */
async function extraSessions(acct: Account, count: number): Promise<string[]> {
  const tokens: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const token = randomToken();
    await rig.store.createUserSession({
      token,
      userId: acct.userId,
      createdAt: rig.ctx.now(),
      expiresAt: rig.ctx.now() + USER_SESSION_TTL_MS,
    });
    tokens.push(token);
  }
  return tokens;
}

interface SignedIn {
  keys: KeyPair;
  installationId: string;
  session: string;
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

function beat(m: SignedIn, body: Record<string, unknown> = {}): Promise<Response> {
  return machineHeartbeatRoute.POST(
    signedRequest(
      m.keys,
      m.installationId,
      m.session,
      `/api/v1/account/machines/${m.installationId}/heartbeat`,
      JSON.stringify(body),
      rig.ctx.now,
      { ip: nextIp() },
    ),
    { params: Promise.resolve({ installationId: m.installationId }) },
  );
}

/** A computer of the account: signed in, and heartbeated a second later
 *  than the one made before it — so "most recently heard" is the last made. */
async function computer(acct: Account, heartbeat: Record<string, unknown> = {}): Promise<SignedIn> {
  const device = await introduceDevice();
  const res = await deviceLoginRoute.POST(
    signedRequest(
      device.keys,
      device.installationId,
      "",
      "/api/v1/auth/device/login",
      JSON.stringify({ userName: acct.userName, password: PASSWORD }),
      rig.ctx.now,
      { ip: nextIp() },
    ),
  );
  if (res.status !== 200) throw new Error(`device login failed: ${res.status} ${await res.text()}`);
  const m: SignedIn = { ...device, session: ((await res.json()) as { token: string }).token };
  rig.advance(1000);
  const heard = await beat(m, heartbeat);
  if (heard.status !== 200) throw new Error(`heartbeat failed: ${heard.status} ${await heard.text()}`);
  return m;
}

/** The website's revoke of one of the account's machines. */
function revokeFromWebsite(acct: Account, installationId: string): Promise<Response> {
  return revokeRoute.POST(jsonPost(`/api/v1/account/machines/${installationId}/revoke`, {}, { cookie: acct.cookie }), {
    params: Promise.resolve({ installationId }),
  });
}

/** A machine's chat identity as its heartbeat says it (0015). */
const CHAT = (letter: string) => ({ chatPeerId: peer(letter), chatPeerProof: `${letter.repeat(86)}==` });

// ---------------------------------------------------------------------------
// The two routes, the directory, the hub

function register(cookie: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return registerRoute.POST(
    new Request("http://tracker.local/api/v1/account/browser/register", {
      method: "POST",
      headers: { "content-type": "application/json", cookie, "x-forwarded-for": nextIp(), ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );
}

function session(headers: Record<string, string> = {}): Promise<Response> {
  return sessionRoute.GET(
    new Request("http://tracker.local/api/v1/account/browser/session", {
      headers: { "x-forwarded-for": nextIp(), ...headers },
    }),
  );
}

interface MachineRow {
  installationId: string;
  label: string | null;
  online: boolean;
  chatPeerId: string | null;
  chatPeerProof: string | null;
  appVersion: string | null;
}

interface SessionBody {
  userName: string;
  roomSuffix: string | null;
  browser: { peerId: string; publicKeyB64: string; name: string; expiresAtMs: number } | null;
  roomHost: { peerId: string; publicKeyB64: string } | null;
  machines: MachineRow[];
}

async function readSession(cookie: string, headers: Record<string, string> = {}): Promise<SessionBody> {
  const res = await session({ cookie, ...headers });
  if (res.status !== 200) throw new Error(`session failed: ${res.status} ${await res.text()}`);
  return (await res.json()) as SessionBody;
}

interface BrowserRow {
  peerId: string;
  publicKeyB64: string;
  name: string;
  roomId: string;
  proofTsMs: number;
  proofSigB64: string;
  seenAtMs: number | null;
}

interface DirectoryBody {
  updateOrders: boolean;
  machines: Array<{ installationId: string }>;
  /** False when the browser list could not be read — then `browsers` is
   *  empty and means "not read", not "nobody signed in". */
  browsersReadable: boolean;
  browsers: BrowserRow[];
}

/** A machine's directory, as the route answers it. */
function askDirectory(m: SignedIn): Promise<Response> {
  return directoryRoute.GET(
    signedRequest(m.keys, m.installationId, m.session, "/api/v1/account/directory", undefined, rig.ctx.now, {
      ip: nextIp(),
    }),
  );
}

async function readDirectory(m: SignedIn): Promise<DirectoryBody> {
  const res = await askDirectory(m);
  if (res.status !== 200) throw new Error(`directory failed: ${res.status} ${await res.text()}`);
  return (await res.json()) as DirectoryBody;
}

/** A live hub record: `host` hosts `roomId`. */
async function hostRoom(host: Identity, roomId: string): Promise<void> {
  const ts_ms = rig.ctx.now();
  const record: HubRoomHost = {
    room_id: roomId,
    host_peer_id: host.peerId,
    host_public_key_b64: host.pubB64,
    ts_ms,
    sig_b64: signText(`OH1-room|${roomId}|${host.peerId}|${host.pubB64}|${ts_ms}`, host.seed),
  };
  await hub.setRoom(roomId, record, false);
}

// ---------------------------------------------------------------------------

describe("the browser's proof (lib/hub-crypto.browserIdentityVerified)", () => {
  it("verifies a proof over exactly its text, by the key that derives the peer id — and nothing else", () => {
    const browser = makeIdentity();
    const other = makeIdentity();
    const tsMs = rig.ctx.now();
    const signed = (id: Identity, peerId: string, roomId: string, at: number) =>
      signText(proofText(peerId, roomId, at), id.seed);
    const proof = {
      peerId: browser.peerId,
      publicKeyB64: browser.pubB64,
      roomId: ROOM_A,
      tsMs,
      sigB64: signed(browser, browser.peerId, ROOM_A, tsMs),
    };
    expect(browserIdentityVerified(proof)).toBe(true);

    // Signed by another key; over another peer id, room or moment.
    expect(browserIdentityVerified({ ...proof, sigB64: signed(other, browser.peerId, ROOM_A, tsMs) })).toBe(false);
    expect(browserIdentityVerified({ ...proof, sigB64: signed(browser, other.peerId, ROOM_A, tsMs) })).toBe(false);
    expect(browserIdentityVerified({ ...proof, sigB64: signed(browser, browser.peerId, ROOM_B, tsMs) })).toBe(false);
    expect(browserIdentityVerified({ ...proof, sigB64: signed(browser, browser.peerId, ROOM_A, tsMs + 1) })).toBe(false);
    // A well-formed key that does not derive the peer id (the other identity's).
    expect(browserIdentityVerified({ ...proof, publicKeyB64: other.pubB64 })).toBe(false);
    expect(browserIdentityVerified({ ...proof, peerId: other.peerId })).toBe(false);
    // Not an Ed25519 signature in the hub's base64: not 64 bytes once
    // decoded (84 characters are 63, 87 are 65), padded, a letter of the
    // standard alphabet; a key that is no libp2p protobuf. (85 characters
    // are not here on purpose: the hub's decoder rounds a last lone
    // character up to a byte, so they decode to 64 — the route's exact
    // shape, not the verifier, is what refuses them.)
    expect(browserIdentityVerified({ ...proof, sigB64: proof.sigB64.slice(0, 84) })).toBe(false);
    expect(browserIdentityVerified({ ...proof, sigB64: `${proof.sigB64}A` })).toBe(false);
    expect(browserIdentityVerified({ ...proof, sigB64: `${proof.sigB64.slice(0, 86)}==` })).toBe(false);
    expect(browserIdentityVerified({ ...proof, sigB64: `${proof.sigB64.slice(0, 85)}+` })).toBe(false);
    expect(browserIdentityVerified({ ...proof, sigB64: `${proof.sigB64.slice(0, 85)}/` })).toBe(false);
    expect(browserIdentityVerified({ ...proof, sigB64: "A".repeat(86) })).toBe(false);
    expect(browserIdentityVerified({ ...proof, publicKeyB64: "A".repeat(48) })).toBe(false);
    expect(browserIdentityVerified({ ...proof, publicKeyB64: "", sigB64: "" })).toBe(false);
  });
});

// ---------------------------------------------------------------------------

describe("registering a browser identity", () => {
  it("a signed-in browser registers its identity: 200, kept on its session for exactly as long as the session lives", async () => {
    const acct = await createAccount("register");
    const browser = makeIdentity();
    const before = (await rig.store.getUserSession(acct.token))!;
    const body = registration(browser, ROOM_A);

    const res = await register(acct.cookie, body);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });

    const now = rig.ctx.now();
    expect(await rig.store.browserIdentityOf(acct.token, now)).toEqual({
      peerId: browser.peerId,
      publicKeyB64: browser.pubB64,
      name: "Alice's browser",
      roomId: ROOM_A,
      proofAt: body.tsMs,
      proofSigB64: body.sigB64,
      seenAt: now,
      // The session's own expiry: the registration is given none of its own.
      expiresAt: before.expiresAt,
    });

    // The session itself is as it was — the same four fields, the same
    // expiry — and no identity rides on the record every auth check reads.
    expect(await rig.store.getUserSession(acct.token)).toEqual(before);
    expect(Object.keys(before).sort()).toEqual(["createdAt", "expiresAt", "token", "userId"]);
  });

  it("needs a signed-in account: no cookie is 401; a Bearer token signs in, as on every account route", async () => {
    const acct = await createAccount("register-auth");
    const browser = makeIdentity();

    const anonymous = await register("", registration(browser, ROOM_A));
    expect(anonymous.status).toBe(401);
    expect(await errorCode(anonymous)).toBe("unauthorized");
    expect(await rig.store.browserIdentityOf(acct.token, rig.ctx.now())).toBeNull();

    const bearer = await register("", registration(browser, ROOM_A), { authorization: `Bearer ${acct.token}` });
    expect(bearer.status).toBe(200);
    expect((await rig.store.browserIdentityOf(acct.token, rig.ctx.now()))?.peerId).toBe(browser.peerId);

    // A session that has expired is no session.
    rig.advance(USER_SESSION_TTL_MS + 1);
    const expired = await register(acct.cookie, registration(makeIdentity(), ROOM_A));
    expect(expired.status).toBe(401);
    expect(await errorCode(expired)).toBe("unauthorized");
  });

  it("takes JSON only: another content type is 400 invalid_body and nothing is stored; a charset is fine", async () => {
    const acct = await createAccount("register-json");
    const browser = makeIdentity();

    const plain = await register(acct.cookie, JSON.stringify(registration(browser, ROOM_A)), { "content-type": "text/plain" });
    expect(plain.status).toBe(400);
    expect(await errorCode(plain)).toBe("invalid_body");
    expect(await rig.store.browserIdentityOf(acct.token, rig.ctx.now())).toBeNull();

    const charset = await register(acct.cookie, registration(browser, ROOM_A), {
      "content-type": "application/json; charset=utf-8",
    });
    expect(charset.status).toBe(200);
  });

  it("the body is exactly the six fields, each what it should be — otherwise 400 invalid_body, and nothing is stored", async () => {
    const acct = await createAccount("register-shape");
    const browser = makeIdentity();
    const good = registration(browser, ROOM_A);
    const without = (field: string) => Object.fromEntries(Object.entries(good).filter(([key]) => key !== field));
    // One session tries six times a minute: the refusals are spread over ten.
    const sessions = await extraSessions(acct, 10);

    const bad: Array<[string, unknown]> = [
      ["not JSON", "{"],
      ["an array", []],
      ["an unknown key", { ...good, installationId: "x" }],
      ...(["peerId", "publicKeyB64", "name", "roomId", "tsMs", "sigB64"] as const).map(
        (field): [string, unknown] => [`${field} missing`, without(field)],
      ),
      // A libp2p Ed25519 peer id, or nothing.
      ["peerId empty", { ...good, peerId: "" }],
      ["peerId one short", { ...good, peerId: good.peerId.slice(0, 51) }],
      ["peerId one long", { ...good, peerId: `${good.peerId}a` }],
      ["peerId not the identity prefix", { ...good, peerId: `11${good.peerId.slice(2)}` }],
      ["peerId with a letter base58 has not", { ...good, peerId: peer("l") }],
      ["publicKeyB64 empty", { ...good, publicKeyB64: "" }],
      ["publicKeyB64 one short", { ...good, publicKeyB64: good.publicKeyB64.slice(0, 47) }],
      ["publicKeyB64 one long", { ...good, publicKeyB64: `${good.publicKeyB64}A` }],
      ["publicKeyB64 padded", { ...good, publicKeyB64: `${good.publicKeyB64}=` }],
      ["publicKeyB64 in the standard alphabet", { ...good, publicKeyB64: `${good.publicKeyB64.slice(0, 47)}+` }],
      ["sigB64 empty", { ...good, sigB64: "" }],
      ["sigB64 one short", { ...good, sigB64: good.sigB64.slice(0, 85) }],
      ["sigB64 one long", { ...good, sigB64: `${good.sigB64}A` }],
      ["sigB64 padded", { ...good, sigB64: `${good.sigB64}==` }],
      ["sigB64 in the standard alphabet", { ...good, sigB64: `${good.sigB64.slice(0, 85)}/` }],
      ["sigB64 a number", { ...good, sigB64: 86 }],
      ["name null", { ...good, name: null }],
      ["name blank", { ...good, name: "   " }],
      ["name 33 characters", { ...good, name: "n".repeat(33) }],
      ["name on two lines", { ...good, name: "two\nlines" }],
      ["name on two lines, Windows style", { ...good, name: "two\r\nlines" }],
      ["name with a carriage return", { ...good, name: "a\rb" }],
      ["name with a tab", { ...good, name: "a\tb" }],
      ["name with a NUL", { ...good, name: `a${String.fromCharCode(0)}b` }],
      ["name with a line separator", { ...good, name: `a${String.fromCharCode(0x2028)}b` }],
      ["name with a paragraph separator", { ...good, name: `a${String.fromCharCode(0x2029)}b` }],
      ["roomId uppercase", { ...good, roomId: ROOM_A.toUpperCase() }],
      ["roomId one short", { ...good, roomId: ROOM_A.slice(0, 31) }],
      ["roomId one long", { ...good, roomId: `${ROOM_A}0` }],
      ["roomId not hex", { ...good, roomId: "g".repeat(32) }],
      ["roomId null", { ...good, roomId: null }],
      ["tsMs a fraction", { ...good, tsMs: 1.5 }],
      ["tsMs negative", { ...good, tsMs: -1 }],
      ["tsMs a string", { ...good, tsMs: String(good.tsMs) }],
      ["tsMs beyond a date", { ...good, tsMs: 1e16 }],
      ["tsMs null", { ...good, tsMs: null }],
    ];

    expect(bad.length).toBeGreaterThan(sessions.length);
    for (const [index, [what, body]] of bad.entries()) {
      const token = sessions[index % sessions.length]!;
      const res = await register(`msw_session=${token}`, body);
      expect(res.status, what).toBe(400);
      expect(await errorCode(res), what).toBe("invalid_body");
      expect(await rig.store.browserIdentityOf(token, rig.ctx.now()), what).toBeNull();
    }
    // None of them was ever a 429: the bucket was never what refused these.
  });

  it("a name is one line of at most 32 CHARACTERS — counted as the column counts them, not in UTF-16 units — and it is kept trimmed", async () => {
    const acct = await createAccount("register-name");
    const browser = makeIdentity();
    const emoji = String.fromCodePoint(0x1f600);

    // Thirty-two characters outside the Basic Multilingual Plane are 64
    // UTF-16 units, and still 32 characters: taken.
    const widest = await register(acct.cookie, registration(browser, ROOM_A, { name: emoji.repeat(32) }));
    expect(widest.status).toBe(200);
    expect((await rig.store.browserIdentityOf(acct.token, rig.ctx.now()))?.name).toBe(emoji.repeat(32));

    const over = await register(acct.cookie, registration(browser, ROOM_A, { name: emoji.repeat(33) }));
    expect(over.status).toBe(400);

    const trimmed = await register(acct.cookie, registration(browser, ROOM_A, { name: "  Alice's browser  " }));
    expect(trimmed.status).toBe(200);
    expect((await rig.store.browserIdentityOf(acct.token, rig.ctx.now()))?.name).toBe("Alice's browser");
  });

  it("the proof's moment is within ten minutes of the server's clock, either way; beyond it is 400 stale_timestamp, and nothing is stored", async () => {
    const acct = await createAccount("register-time");
    const browser = makeIdentity();
    const now = rig.ctx.now();

    // One millisecond beyond the window on either side: refused, and the
    // session still has no identity.
    for (const tsMs of [now + BROWSER_PROOF_FRESHNESS_MS + 1, now - BROWSER_PROOF_FRESHNESS_MS - 1]) {
      const stale = await register(acct.cookie, registration(browser, ROOM_A, { tsMs }));
      expect(stale.status, `tsMs ${tsMs - now}`).toBe(400);
      expect(await errorCode(stale)).toBe("stale_timestamp");
      expect(await rig.store.browserIdentityOf(acct.token, rig.ctx.now())).toBeNull();
    }

    // Exactly ten minutes on either side: inside.
    for (const tsMs of [now + BROWSER_PROOF_FRESHNESS_MS, now - BROWSER_PROOF_FRESHNESS_MS]) {
      const edge = await register(acct.cookie, registration(browser, ROOM_A, { tsMs }));
      expect(edge.status, `tsMs ${tsMs - now}`).toBe(200);
    }
  });

  it("a proof that does not verify is 403 forbidden — the same answer for every way it can fail — and nothing is stored", async () => {
    const acct = await createAccount("register-proof");
    const browser = makeIdentity();
    const other = makeIdentity();
    const honest = registration(browser, ROOM_A);
    // Seven attempts, and a session may make six a minute.
    const sessions = await extraSessions(acct, 2);

    const refused: Array<[string, Registration]> = [
      ["signed by another key", { ...honest, sigB64: signText(proofText(browser.peerId, ROOM_A, honest.tsMs), other.seed) }],
      ["a key that does not derive the peer id", { ...honest, publicKeyB64: other.pubB64 }],
      ["another identity's peer id", { ...honest, peerId: other.peerId }],
      ["signed for another room", registration(browser, ROOM_A, { signed: { roomId: ROOM_B } })],
      ["signed for another moment", registration(browser, ROOM_A, { signed: { tsMs: honest.tsMs - 1 } })],
      ["a moment other than the one it signed", { ...honest, tsMs: honest.tsMs + 1 }],
      ["not a signature", { ...honest, sigB64: "A".repeat(86) }],
    ];

    const answers = new Set<string>();
    for (const [index, [what, body]] of refused.entries()) {
      const token = sessions[index % sessions.length]!;
      const res = await register(`msw_session=${token}`, body);
      expect(res.status, what).toBe(403);
      answers.add(await res.text());
      expect(await rig.store.browserIdentityOf(token, rig.ctx.now()), what).toBeNull();
    }
    // One answer, byte for byte: nothing in it says which check failed.
    expect(answers.size).toBe(1);
    expect(JSON.parse([...answers][0]!)).toEqual({
      error: {
        code: "forbidden",
        message: "proof verification failed (signature, or key does not derive the peer id)",
        retryable: false,
      },
    });
  });

  it("nobody is refused for a peer id someone else holds: whoever holds the key takes the identity over, and is answered 200", async () => {
    // The same peer id cannot sit under two sessions at once — and the one
    // who can move it is the holder of its key. So, taken in turn, there is
    // no "taken" answer, and no refusal that would say who holds a peer id.
    // (Taken in the SAME instant is the one refusal: further down.)
    const alice = await createAccount("holder");
    const bob = await createAccount("rival");
    const browser = makeIdentity();
    const peersOf = async (acct: Account) =>
      (await rig.store.listAccountBrowsers(acct.userId, ROOM_A, rig.ctx.now())).map((b) => b.peerId);

    expect((await register(alice.cookie, registration(browser, ROOM_A))).status).toBe(200);
    expect(await peersOf(alice)).toEqual([browser.peerId]);
    expect(await peersOf(bob)).toEqual([]);

    // The same peer id under a session of ANOTHER account: taken, and no
    // longer on Alice's session.
    const takeover = await register(bob.cookie, registration(browser, ROOM_A));
    expect(takeover.status).toBe(200);
    expect(await rig.store.browserIdentityOf(alice.token, rig.ctx.now())).toBeNull();
    expect(await peersOf(alice)).toEqual([]);
    expect(await peersOf(bob)).toEqual([browser.peerId]);

    // And back, under a second session of her own account: Bob's is gone.
    const second = await anotherSession(alice);
    expect((await register(`msw_session=${second}`, registration(browser, ROOM_A))).status).toBe(200);
    expect(await rig.store.browserIdentityOf(bob.token, rig.ctx.now())).toBeNull();
    expect(await peersOf(alice)).toEqual([browser.peerId]);
  });

  it("a session holds one identity: registering again replaces the one it had", async () => {
    const acct = await createAccount("replace");
    const first = makeIdentity();
    const second = makeIdentity();

    expect((await register(acct.cookie, registration(first, ROOM_A, { name: "First" }))).status).toBe(200);
    rig.advance(1000);
    expect((await register(acct.cookie, registration(second, ROOM_B, { name: "Second" }))).status).toBe(200);

    expect(await rig.store.browserIdentityOf(acct.token, rig.ctx.now())).toMatchObject({
      peerId: second.peerId,
      roomId: ROOM_B,
      name: "Second",
    });
    expect(await rig.store.listAccountBrowsers(acct.userId, ROOM_A, rig.ctx.now())).toEqual([]);
    expect((await rig.store.listAccountBrowsers(acct.userId, ROOM_B, rig.ctx.now())).map((b) => b.peerId)).toEqual([
      second.peerId,
    ]);
  });

  it("adds nothing to the account's machines: a browser is no machine", async () => {
    const acct = await createAccount("no-machine");
    const a = await computer(acct, { roomId: ROOM_A });
    const websiteList = async () =>
      (
        await machinesRoute.GET(
          new Request("http://tracker.local/api/v1/account/machines", {
            headers: { cookie: acct.cookie, "x-forwarded-for": nextIp() },
          }),
        )
      ).json();
    const rowsBefore = await rig.store.listAccountMachines(acct.userId);
    const websiteBefore = await websiteList();

    expect((await register(acct.cookie, registration(makeIdentity(), ROOM_A))).status).toBe(200);

    expect(await rig.store.listAccountMachines(acct.userId)).toEqual(rowsBefore);
    expect(await websiteList()).toEqual(websiteBefore);
    // And the machine's own directory has no browser among its machines.
    expect((await readDirectory(a)).machines.map((row) => row.installationId)).toEqual([a.installationId]);
  });

  it("six attempts a minute per session, then 429 rate_limited — a refused attempt counts, and the next minute is a fresh one", async () => {
    const acct = await createAccount("register-rate");
    const browser = makeIdentity();
    const notAProof = { sigB64: "A".repeat(86) };

    // Six refusals spend the session's allowance...
    for (let i = 0; i < 6; i += 1) {
      expect((await register(acct.cookie, registration(browser, ROOM_A, notAProof))).status).toBe(403);
    }
    const limited = await register(acct.cookie, registration(browser, ROOM_A));
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: { code: "rate_limited", message: "rate limit exceeded", retryable: true } });
    expect(await rig.store.browserIdentityOf(acct.token, rig.ctx.now())).toBeNull();

    // ...and the next minute is a fresh one.
    rig.advance(60_000);
    for (let i = 0; i < 6; i += 1) {
      expect((await register(acct.cookie, registration(browser, ROOM_A))).status, `registration ${i + 1}`).toBe(200);
    }
    expect((await register(acct.cookie, registration(browser, ROOM_A))).status).toBe(429);
  });

  it("behind the session's bucket the per-IP account bucket holds, as on every account route: 21 from one address is 429", async () => {
    const sessions: string[] = [];
    for (const name of ["bucket-one", "bucket-two", "bucket-three", "bucket-four"]) {
      sessions.push((await createAccount(name)).cookie);
    }
    const browser = makeIdentity();
    const oneAddress = { "x-forwarded-for": "203.0.113.9" };

    // Four sessions, five each, from one address: twenty, all taken.
    for (const cookie of sessions) {
      for (let i = 0; i < 5; i += 1) {
        expect((await register(cookie, registration(browser, ROOM_A), oneAddress)).status).toBe(200);
      }
    }
    // The twenty-first from the address is refused, whatever session asks...
    expect((await register(sessions[0]!, registration(browser, ROOM_A), oneAddress)).status).toBe(429);
    // ...and the same session's sixth, from another address, is taken.
    expect((await register(sessions[0]!, registration(browser, ROOM_A))).status).toBe(200);
  });

  it("registering the peer id a session already holds is a plain 200: the registration is set again — not refused, and not two", async () => {
    // A displaced browser registers again, and again, until its session
    // answers its own peer id; and a browser that was not displaced may
    // register again all the same. Neither is ever a "taken" answer.
    const acct = await createAccount("same-again");
    const browser = makeIdentity();
    expect((await register(acct.cookie, registration(browser, ROOM_A, { name: "Again" }))).status).toBe(200);

    rig.advance(60_000);
    const again = registration(browser, ROOM_A, { name: "Again" });
    const res = await register(acct.cookie, again);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });

    // The registration as it stands is the later one — proof and all — and
    // it is one.
    expect(await rig.store.browserIdentityOf(acct.token, rig.ctx.now())).toMatchObject({
      peerId: browser.peerId,
      proofAt: again.tsMs,
      proofSigB64: again.sigB64,
      seenAt: again.tsMs,
    });
    expect(await rig.store.listAccountBrowsers(acct.userId, ROOM_A, rig.ctx.now())).toHaveLength(1);
    expect((await readSession(acct.cookie)).browser).toMatchObject({ peerId: browser.peerId, name: "Again" });
  });

  it("several tabs of one browser — one session, one address — each registering again at most once a minute: six go through every minute; a seventh waits for the next one", async () => {
    const acct = await createAccount("tabs");
    const browser = makeIdentity();
    const oneAddress = { "x-forwarded-for": "203.0.113.77" };
    const tabs = 7;

    for (let minute = 1; minute <= 12; minute += 1) {
      const statuses: number[] = [];
      for (let tab = 0; tab < tabs; tab += 1) {
        statuses.push((await register(acct.cookie, registration(browser, ROOM_A), oneAddress)).status);
      }
      // Six a minute is the session's bucket: every one of the six goes
      // through, every minute — the seventh is told to wait, and does.
      expect(statuses, `minute ${minute}`).toEqual([200, 200, 200, 200, 200, 200, 429]);
      rig.advance(60_000);
    }
    // Registered — once, not seven times over.
    expect(await rig.store.listAccountBrowsers(acct.userId, ROOM_A, rig.ctx.now())).toHaveLength(1);
    expect((await readSession(acct.cookie, oneAddress)).browser).toMatchObject({ peerId: browser.peerId });
  });

  it("and each tab's attempt is one of the address's twenty: after six tabs, fourteen other account calls from the same address still go through — the next is 429", async () => {
    const acct = await createAccount("tabs-address");
    const browser = makeIdentity();
    const oneAddress = { "x-forwarded-for": "203.0.113.78" };
    for (let tab = 0; tab < 6; tab += 1) {
      expect((await register(acct.cookie, registration(browser, ROOM_A), oneAddress)).status).toBe(200);
    }
    // Other account calls from the address — here, other sessions of it registering.
    for (const token of await extraSessions(acct, 14)) {
      expect((await register(`msw_session=${token}`, registration(browser, ROOM_A), oneAddress)).status).toBe(200);
    }
    // Twenty spent: the twenty-first is refused before its session is
    // looked at...
    const refused = await register(acct.cookie, registration(browser, ROOM_A), oneAddress);
    expect(refused.status).toBe(429);
    expect(await refused.json()).toEqual({ error: { code: "rate_limited", message: "rate limit exceeded", retryable: true } });
    // ...and a minute later the same tab goes through again.
    rig.advance(60_000);
    expect((await register(acct.cookie, registration(browser, ROOM_A), oneAddress)).status).toBe(200);
  });

  it("a registration the index refuses — two sessions registering one peer id in the same instant — is 409 identity_taken, retryable, and is not logged as registered", async () => {
    // The instant itself needs Postgres (tests/account-browser-server-pg.test.ts
    // holds it for real); here the store is made to answer as it does then.
    const acct = await createAccount("identity-taken");
    const browser = makeIdentity();
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => {
      lines.push(String(line));
    });
    vi.spyOn(rig.store, "registerBrowserIdentity").mockResolvedValue("identity_taken");

    const res = await register(acct.cookie, registration(browser, ROOM_A, { name: "A Private Name" }));

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: {
        code: "identity_taken",
        message: "another session registered this peer id in the same instant; register again later",
        retryable: true,
      },
    });
    // Said as the race it is — and as nothing else: no "registered" line.
    expect(lines.filter((line) => line.includes("account_browser_registered"))).toEqual([]);
    const said = lines.filter((line) => line.includes("account_browser_registration_taken"));
    expect(said).toHaveLength(1);
    expect(JSON.parse(said[0]!)).toMatchObject({
      event: "account_browser_registration_taken",
      userId: acct.userId,
      peerId: browser.peerId,
    });
    for (const line of lines) {
      expect(line).not.toContain("A Private Name");
      expect(line).not.toContain(acct.token);
    }
    // Nothing was stored, and the next registration goes through as ever.
    expect(await rig.store.browserIdentityOf(acct.token, rig.ctx.now())).toBeNull();
    vi.restoreAllMocks();
    expect((await register(acct.cookie, registration(browser, ROOM_A))).status).toBe(200);
  });

  it("the store's three answers are the route's three: registered is 200, session_gone is 401 unauthorized — the same answer as to no session — and identity_taken is 409", async () => {
    const acct = await createAccount("three-answers");
    const browser = makeIdentity();
    const noSession = await register("", registration(browser, ROOM_A));
    const storeSpy = vi.spyOn(rig.store, "registerBrowserIdentity");

    storeSpy.mockResolvedValue("registered");
    expect((await register(acct.cookie, registration(browser, ROOM_A))).status).toBe(200);

    // The session ended before the store's look, or between its liveness
    // read and its set: the answer says "no session" — exactly as to a
    // stranger, for it tells nothing about when it ended.
    storeSpy.mockResolvedValue("session_gone");
    const gone = await register(acct.cookie, registration(browser, ROOM_A));
    expect(gone.status).toBe(401);
    expect(await gone.json()).toEqual(await noSession.json());

    storeSpy.mockResolvedValue("identity_taken");
    const taken = await register(acct.cookie, registration(browser, ROOM_A));
    expect(taken.status).toBe(409);
    expect(await errorCode(taken)).toBe("identity_taken");
  });

  it("logs that a browser registered — the account and the peer id, never the name, the proof or the session", async () => {
    const acct = await createAccount("register-log");
    const browser = makeIdentity();
    const body = registration(browser, ROOM_A, { name: "A Private Name" });
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => {
      lines.push(String(line));
    });

    expect((await register(acct.cookie, body)).status).toBe(200);

    const events = lines.filter((line) => line.includes("account_browser_registered"));
    expect(events).toHaveLength(1);
    expect(JSON.parse(events[0]!)).toMatchObject({ event: "account_browser_registered", userId: acct.userId, peerId: browser.peerId });
    for (const line of lines) {
      expect(line).not.toContain("A Private Name");
      expect(line).not.toContain(acct.token);
      expect(line).not.toContain(body.sigB64);
    }
  });
});

// ---------------------------------------------------------------------------

describe("GET /api/v1/account/browser/session", () => {
  it("is asked with the cookie alone: none is 401, a Bearer token is not looked at, and a stale cookie is not fallen through from", async () => {
    const acct = await createAccount("session-cookie");

    const anonymous = await session();
    expect(anonymous.status).toBe(401);
    expect(await errorCode(anonymous)).toBe("unauthorized");

    // A token that would sign in on any other account route signs in on none here.
    const bearerOnly = await session({ authorization: `Bearer ${acct.token}` });
    expect(bearerOnly.status).toBe(401);
    expect(await errorCode(bearerOnly)).toBe("unauthorized");

    const staleCookie = await session({ cookie: "msw_session=deadbeef", authorization: `Bearer ${acct.token}` });
    expect(staleCookie.status).toBe(401);

    // The same two headers on /me: signed in, by the Bearer — the precedence
    // every other account route has. The browser routes are the ones a page
    // of this website runs, and a page holds no token to put in a header.
    const onMe = await meRoute.GET(
      new Request("http://tracker.local/api/v1/account/me", {
        headers: { cookie: "msw_session=deadbeef", authorization: `Bearer ${acct.token}`, "x-forwarded-for": nextIp() },
      }),
    );
    expect(onMe.status).toBe(200);
  });

  it("answers the account's user name as the server spells it, and expires with the session", async () => {
    const acct = await createAccount("Spelled-Name");
    expect((await readSession(acct.cookie)).userName).toBe("spelled-name");

    rig.advance(USER_SESSION_TTL_MS + 1);
    const expired = await session({ cookie: acct.cookie });
    expect(expired.status).toBe(401);
    expect(await errorCode(expired)).toBe("unauthorized");
  });

  it("answers exactly the five keys, and carries no secret", async () => {
    const acct = await createAccount("session-shape");
    const a = await computer(acct, { roomId: ROOM_A, signalingDeviceId: "0123456789abcdef", ...CHAT("a"), appVersion: "0.20.0" });
    const b = await computer(acct, { roomId: ROOM_A, ...CHAT("b") });
    await hostRoom(makeIdentity(), ROOM_A);
    expect((await register(acct.cookie, registration(makeIdentity(), ROOM_A))).status).toBe(200);

    const body = await readSession(acct.cookie);
    expect(Object.keys(body)).toEqual(["userName", "roomSuffix", "browser", "roomHost", "machines"]);
    expect(body.machines).toHaveLength(2);
    // Every machine row: exactly these six.
    for (const row of body.machines) {
      expect(Object.keys(row).sort()).toEqual(["appVersion", "chatPeerId", "chatPeerProof", "installationId", "label", "online"]);
    }
    // No session token of either kind, and no signaling id.
    const text = JSON.stringify(body);
    for (const secret of [acct.token, a.session, b.session, "0123456789abcdef", "signaling"]) {
      expect(text).not.toContain(secret);
    }
  });

  it("returns no room id: eight characters of the account's room, and not one field of the answer is a 32-hex id", async () => {
    const acct = await createAccount("no-room-id");
    // Two rooms, the account's being the one heard last; the hub knows both.
    await computer(acct, { roomId: ROOM_B });
    await computer(acct, { roomId: ROOM_A });
    await hostRoom(makeIdentity(), ROOM_A);
    await hostRoom(makeIdentity(), ROOM_B);
    expect((await register(acct.cookie, registration(makeIdentity(), ROOM_A))).status).toBe(200);

    const body = await readSession(acct.cookie);
    // What the website says of a room — as its machine list does — and no more (ADR-046).
    expect(Object.keys(body)).toEqual(["userName", "roomSuffix", "browser", "roomHost", "machines"]);
    expect(body.roomSuffix).toBe(ROOM_A.slice(-8));
    expect(body.roomHost).not.toBeNull();

    // THE PIN. No field of the answer, at any depth, is a room id; neither
    // room of this account's appears anywhere in it, nor a key of that name.
    const ROOM_ID = /^[0-9a-f]{32}$/;
    expect(ROOM_A).toMatch(ROOM_ID); // the pin would know one if it saw one
    for (const field of stringsOf(body)) expect(field, field).not.toMatch(ROOM_ID);
    const text = JSON.stringify(body);
    expect(text).not.toContain(ROOM_A);
    expect(text).not.toContain(ROOM_B);
    expect(text).not.toContain("roomId");
  });

  it("roomSuffix is the last eight characters of where the account's most recently heard active computer is — null with no active computer, or none in a room", async () => {
    const acct = await createAccount("session-room");

    // No computer at all.
    expect(await readSession(acct.cookie)).toEqual({
      userName: "session-room",
      roomSuffix: null,
      browser: null,
      roomHost: null,
      machines: [],
    });

    // A computer that never said a room.
    await computer(acct);
    expect(await readSession(acct.cookie)).toMatchObject({ roomSuffix: null, roomHost: null, machines: [] });

    // One in room A; then one in room B, heard later.
    const a = await computer(acct, { roomId: ROOM_A });
    expect((await readSession(acct.cookie)).roomSuffix).toBe(ROOM_A.slice(-8));
    const b = await computer(acct, { roomId: ROOM_B });
    expect((await readSession(acct.cookie)).roomSuffix).toBe(ROOM_B.slice(-8));
    // A is heard again: the account is back in room A.
    rig.advance(1000);
    expect((await beat(a)).status).toBe(200);
    expect((await readSession(acct.cookie)).roomSuffix).toBe(ROOM_A.slice(-8));

    // A revoked computer does not count, and one that left does not either.
    expect((await revokeFromWebsite(acct, a.installationId)).status).toBe(200);
    expect((await readSession(acct.cookie)).roomSuffix).toBe(ROOM_B.slice(-8));
    expect((await beat(b, { roomId: null })).status).toBe(200);
    expect(await readSession(acct.cookie)).toMatchObject({ roomSuffix: null, roomHost: null });
  });

  it("roomHost is the hub's record of the room the BROWSER registered for, two fields — and only while an active computer of this user is in it", async () => {
    const acct = await createAccount("session-host");
    const a = await computer(acct, { roomId: ROOM_A });
    const host = makeIdentity();

    // The hub knows who hosts room A, but the browser has no room of its
    // own yet: nothing to say.
    await hostRoom(host, ROOM_A);
    expect((await readSession(acct.cookie)).roomHost).toBeNull();

    // Registered for room A: who hosts it.
    expect((await register(acct.cookie, registration(makeIdentity(), ROOM_A))).status).toBe(200);
    expect((await readSession(acct.cookie)).roomHost).toEqual({ peerId: host.peerId, publicKeyB64: host.pubB64 });

    // The record lapses at the hub.
    rig.advance(301_000);
    expect((await readSession(acct.cookie)).roomHost).toBeNull();

    // A live record of the room is not answered once the account's computer
    // has LEFT it: the gate is the account's computer in the room, not the hub.
    await hostRoom(host, ROOM_A);
    rig.advance(1000);
    expect((await beat(a, { roomId: null })).status).toBe(200);
    expect((await readSession(acct.cookie)).roomHost).toBeNull();
    expect(await hub.getRoom(ROOM_A)).not.toBeNull();

    // And it is answered again with the computer.
    rig.advance(1000);
    expect((await beat(a, { roomId: ROOM_A })).status).toBe(200);
    expect((await readSession(acct.cookie)).roomHost).toEqual({ peerId: host.peerId, publicKeyB64: host.pubB64 });
  });

  it("roomHost follows the room the browser registered for, not another room its account's computers are in", async () => {
    const acct = await createAccount("session-host-rooms");
    // Room A is heard last: it is the account's room.
    await computer(acct, { roomId: ROOM_B });
    await computer(acct, { roomId: ROOM_A });
    const hostA = makeIdentity();
    const hostB = makeIdentity();
    await hostRoom(hostA, ROOM_A);
    await hostRoom(hostB, ROOM_B);

    // Registered for room B: B's host, though the account's room is A.
    expect((await register(acct.cookie, registration(makeIdentity(), ROOM_B))).status).toBe(200);
    expect(await readSession(acct.cookie)).toMatchObject({
      roomSuffix: ROOM_A.slice(-8),
      roomHost: { peerId: hostB.peerId, publicKeyB64: hostB.pubB64 },
    });
  });

  it("roomHost is an extra: with a hub that cannot be read, or none configured, the rest of the answer stands", async () => {
    const acct = await createAccount("session-hub-down");
    await computer(acct, { roomId: ROOM_A });
    await hostRoom(makeIdentity(), ROOM_A);
    expect((await register(acct.cookie, registration(makeIdentity(), ROOM_A))).status).toBe(200);
    const whole = await readSession(acct.cookie);
    expect(whole.roomHost).not.toBeNull();

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(hub, "getRoom").mockRejectedValue(new Error("upstash get 500"));
    const unreadable = await readSession(acct.cookie);
    expect(unreadable).toEqual({ ...whole, roomHost: null });
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("account_browser_room_host_unreadable"));
    vi.restoreAllMocks();

    setHubStore(null);
    const unconfigured = await readSession(acct.cookie);
    expect(unconfigured).toEqual({ ...whole, roomHost: null });
  });

  it("a registered browser sees itself — peer id, public key, name and its session's expiry — and, before it has registered, nothing", async () => {
    const acct = await createAccount("session-browser");
    await computer(acct, { roomId: ROOM_A });
    expect((await readSession(acct.cookie)).browser).toBeNull();

    const browser = makeIdentity();
    expect((await register(acct.cookie, registration(browser, ROOM_A, { name: "Phone" }))).status).toBe(200);
    const expiresAt = (await rig.store.getUserSession(acct.token))!.expiresAt;
    expect((await readSession(acct.cookie)).browser).toEqual({
      peerId: browser.peerId,
      publicKeyB64: browser.pubB64,
      name: "Phone",
      expiresAtMs: expiresAt,
    });
  });

  it("machines are the account's active computers in the room the BROWSER registered for — none before it has, none from another room, never a revoked one", async () => {
    const acct = await createAccount("session-machines");
    // Made first, so the two in room A are the most recently heard.
    const elsewhere = await computer(acct, { roomId: ROOM_B });
    const loner = await computer(acct);
    const a = await computer(acct, { roomId: ROOM_A, label: "Alpha", ...CHAT("a"), appVersion: "0.20.0" });
    const b = await computer(acct, { roomId: ROOM_A, ...CHAT("b") });
    const listedIds = async () =>
      (await readSession(acct.cookie)).machines.map((row) => row.installationId).sort();

    // Not registered: no room of its own, so no computers — the account's
    // room is still named, by its suffix.
    expect(await readSession(acct.cookie)).toMatchObject({ roomSuffix: ROOM_A.slice(-8), machines: [] });

    // Registered for a room no computer of the account is in.
    expect((await register(acct.cookie, registration(makeIdentity(), ROOM_EMPTY))).status).toBe(200);
    expect(await readSession(acct.cookie)).toMatchObject({ roomSuffix: ROOM_A.slice(-8), machines: [] });

    // Registered for room A: its two computers, by the fields a chat needs.
    expect((await register(acct.cookie, registration(makeIdentity(), ROOM_A))).status).toBe(200);
    const listed = (await readSession(acct.cookie)).machines;
    expect(listed.map((row) => row.installationId).sort()).toEqual([a.installationId, b.installationId].sort());
    expect(listed.find((row) => row.installationId === a.installationId)).toEqual({
      installationId: a.installationId,
      label: "Alpha",
      online: true,
      chatPeerId: peer("a"),
      chatPeerProof: `${"a".repeat(86)}==`,
      appVersion: "0.20.0",
    });
    // One that said no version has none, and one that was never named has no label.
    expect(listed.find((row) => row.installationId === b.installationId)).toMatchObject({ label: null, appVersion: null });

    // Revoked while listed: gone at the next ask.
    expect((await revokeFromWebsite(acct, b.installationId)).status).toBe(200);
    expect(await listedIds()).toEqual([a.installationId]);
    void elsewhere;
    void loner;
  });

  it("online is the dashboard's word: a computer is online while it heartbeated inside two and a half minutes", async () => {
    const acct = await createAccount("session-online");
    const a = await computer(acct, { roomId: ROOM_A });
    expect((await register(acct.cookie, registration(makeIdentity(), ROOM_A))).status).toBe(200);

    rig.advance(149_999);
    expect((await readSession(acct.cookie)).machines[0]).toMatchObject({ installationId: a.installationId, online: true });
    rig.advance(2);
    expect((await readSession(acct.cookie)).machines[0]).toMatchObject({ installationId: a.installationId, online: false });
  });

  it("says the browser was seen — at most once a minute — and the machines read it; nothing is written for a session with no identity", async () => {
    const acct = await createAccount("session-seen");
    const a = await computer(acct, { roomId: ROOM_A });
    const seenAt = async () => (await rig.store.listAccountBrowsers(acct.userId, ROOM_A, rig.ctx.now()))[0]?.seenAt;
    const seenByMachines = async () => (await readDirectory(a)).browsers.map((row) => row.seenAtMs);

    // Not registered: nothing to stamp, and no identity anywhere.
    await readSession(acct.cookie);
    expect(await seenAt()).toBeUndefined();
    expect((await readDirectory(a)).browsers).toEqual([]);

    const registeredAt = rig.ctx.now();
    expect((await register(acct.cookie, registration(makeIdentity(), ROOM_A))).status).toBe(200);
    expect(await seenAt()).toBe(registeredAt);

    // Half a minute on the stamp is not a minute old: the ask writes
    // nothing, and what a machine sees is where the stamp was.
    rig.advance(30_000);
    await readSession(acct.cookie);
    expect(await seenAt()).toBe(registeredAt);
    expect(await seenByMachines()).toEqual([registeredAt]);

    // A minute old: moved — and what a machine sees moves with it.
    rig.advance(30_000);
    await readSession(acct.cookie);
    expect(await seenAt()).toBe(registeredAt + 60_000);
    expect(await seenByMachines()).toEqual([registeredAt + 60_000]);
  });

  it("writes chat_seen_at at most once a minute: two polls within a minute are one write", async () => {
    const acct = await createAccount("session-seen-minute");
    await computer(acct, { roomId: ROOM_A });
    const registeredAt = rig.ctx.now();
    expect((await register(acct.cookie, registration(makeIdentity(), ROOM_A))).status).toBe(200);

    // A write moves the stamp to the moment of its poll; a poll that writes
    // nothing leaves it where it was. So the writes of a poll are 0 or 1,
    // read off the stamp.
    const stamp = async () => (await rig.store.listAccountBrowsers(acct.userId, ROOM_A, rig.ctx.now()))[0]?.seenAt;
    const poll = async (): Promise<0 | 1> => {
      const before = await stamp();
      expect((await session({ cookie: acct.cookie })).status).toBe(200);
      return (await stamp()) === before ? 0 : 1;
    };

    // The browser polls every half minute. The registration stamped
    // chat_seen_at; a poll writes once that stamp is a minute old, and then
    // not again for a minute: one write a minute, however often it asks.
    rig.advance(30_000);
    expect(await poll()).toBe(0);
    rig.advance(30_000);
    expect(await poll()).toBe(1);
    rig.advance(30_000);
    expect(await poll()).toBe(0);
    rig.advance(30_000);
    expect(await poll()).toBe(1);
    expect(await stamp()).toBe(registeredAt + 120_000);
  });

  it("app versions are an extra: when their rows cannot be read, the answer stands without them", async () => {
    const acct = await createAccount("session-versions");
    await computer(acct, { roomId: ROOM_A, appVersion: "0.20.0" });
    expect((await register(acct.cookie, registration(makeIdentity(), ROOM_A))).status).toBe(200);
    const whole = await readSession(acct.cookie);
    expect(whole.machines[0]?.appVersion).toBe("0.20.0");

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(rig.store, "listMachineUpdates").mockRejectedValue(
      new Error('relation "account_machine_updates" does not exist'),
    );
    const without = await readSession(acct.cookie);
    expect(without).toEqual({ ...whole, machines: [{ ...whole.machines[0]!, appVersion: null }] });
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("account_browser_updates_unreadable"));
  });

  it("is not cached", async () => {
    const acct = await createAccount("session-cache");
    const res = await session({ cookie: acct.cookie });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("is polled, so it has a bucket of its own — 120 a minute per address — and the account routes' 20 are not spent by it", async () => {
    const acct = await createAccount("session-rate");
    const oneAddress = { "x-forwarded-for": "203.0.113.10", cookie: acct.cookie };

    const limit = DEFAULT_RATE_LIMITS.publicPerIp;
    for (let i = 0; i < limit; i += 1) {
      expect((await session(oneAddress)).status, `ask ${i + 1}`).toBe(200);
    }
    const limited = await session(oneAddress);
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: { code: "rate_limited", message: "rate limit exceeded", retryable: true } });
    // Another address, and the next minute, are fresh.
    expect((await session({ cookie: acct.cookie })).status).toBe(200);
    rig.advance(60_000);
    expect((await session(oneAddress)).status).toBe(200);

    // The account routes' bucket was not touched by the hundred-and-twenty polls.
    const onMe = await meRoute.GET(
      new Request("http://tracker.local/api/v1/account/me", {
        headers: { cookie: acct.cookie, "x-forwarded-for": "203.0.113.10" },
      }),
    );
    expect(onMe.status).toBe(200);
  });
});

// ---------------------------------------------------------------------------

describe("the machine directory lists the browsers of the room", () => {
  /** What a machine's directory says of a registration: every field. */
  function rowOf(body: Registration, seenAtMs: number): BrowserRow {
    return {
      peerId: body.peerId,
      publicKeyB64: body.publicKeyB64,
      name: body.name,
      roomId: body.roomId,
      proofTsMs: body.tsMs,
      proofSigB64: body.sigB64,
      seenAtMs,
    };
  }

  it("a machine sees its account's browsers registered for ITS room, with what it needs to address and check one — and never among the machines", async () => {
    const acct = await createAccount("dir-owner");
    const a = await computer(acct, { roomId: ROOM_A });
    const b = await computer(acct, { roomId: ROOM_B });
    const before = await readDirectory(a);

    const inRoom = makeIdentity();
    const alsoInRoom = makeIdentity();
    const elsewhere = makeIdentity();
    // One identity to a session: each browser registers under its own.
    const [otherTab, third] = [await anotherSession(acct), await anotherSession(acct)];
    const first = registration(inRoom, ROOM_A, { name: "Laptop browser" });
    const seenFirst = rig.ctx.now();
    expect((await register(acct.cookie, first)).status).toBe(200);
    rig.advance(1000);
    const later = registration(alsoInRoom, ROOM_A, { name: "Other tab" });
    expect((await register(`msw_session=${otherTab}`, later)).status).toBe(200);
    const inRoomB = registration(elsewhere, ROOM_B);
    expect((await register(`msw_session=${third}`, inRoomB)).status).toBe(200);

    // Room A's machine: both browsers registered for room A, the most
    // recently seen first.
    const after = await readDirectory(a);
    expect(after.browsers).toEqual([rowOf(later, rig.ctx.now()), rowOf(first, seenFirst)]);
    expect(Object.keys(after.browsers[0]!).sort()).toEqual([
      "name",
      "peerId",
      "proofSigB64",
      "proofTsMs",
      "publicKeyB64",
      "roomId",
      "seenAtMs",
    ]);

    // Room B's machine sees the one browser registered for room B.
    expect((await readDirectory(b)).browsers).toEqual([rowOf(inRoomB, rig.ctx.now())]);

    // The browser list comes last, and nothing else in the answer changed:
    // no browser is among the machines, and the machines are as they were —
    // as is the whole answer, with the list as empty as it was before, and
    // `browsersReadable` (added 2026-12-27, said beside the list) true in
    // both.
    expect(Object.keys(after)).toEqual(["updateOrders", "machines", "browsersReadable", "browsers"]);
    expect(after.browsersReadable).toBe(true);
    const { browsers, ...rest } = after;
    expect({ ...rest, browsers: [] }).toEqual(before);
    expect(after.machines.map((m) => m.installationId)).toEqual([a.installationId]);
    expect(browsers.map((entry) => entry.peerId)).toEqual([alsoInRoom.peerId, inRoom.peerId]);

    // What the directory says is enough to check the proof, as an app does:
    // it verifies for the room it was registered for, and for no other.
    const said = after.browsers.find((entry) => entry.peerId === inRoom.peerId)!;
    const check = (roomId: string) =>
      browserIdentityVerified({
        peerId: said.peerId,
        publicKeyB64: said.publicKeyB64,
        roomId,
        tsMs: said.proofTsMs,
        sigB64: said.proofSigB64,
      });
    expect(check(ROOM_A)).toBe(true);
    expect(check(ROOM_B)).toBe(false);
  });

  it("stays inside the account and the room: another account's browser is never listed, the same room id or not; a machine in no room lists none", async () => {
    const acct = await createAccount("dir-inside");
    const a = await computer(acct, { roomId: ROOM_A });
    const outsider = await createAccount("dir-outsider");
    const theirMachine = await computer(outsider, { roomId: ROOM_A });

    // Another account, the SAME room id.
    const theirs = await register(outsider.cookie, registration(makeIdentity(), ROOM_A, { name: "Outsider's browser" }));
    expect(theirs.status).toBe(200);
    expect((await readDirectory(a)).browsers).toEqual([]);

    // This account's browser: seen by this account's machine, and by nobody else's.
    const ours = await register(acct.cookie, registration(makeIdentity(), ROOM_A, { name: "Owner's browser" }));
    expect(ours.status).toBe(200);
    const names = async (m: SignedIn) => (await readDirectory(m)).browsers.map((entry) => entry.name);
    expect(await names(a)).toEqual(["Owner's browser"]);
    expect(await names(theirMachine)).toEqual(["Outsider's browser"]);

    // A machine in no room.
    const loner = await computer(acct);
    expect(await readDirectory(loner)).toEqual({ updateOrders: false, machines: [], browsers: [], browsersReadable: true });
  });

  it("follows the session: signed out, the browser is gone from the machines' lists", async () => {
    const acct = await createAccount("dir-follow");
    const a = await computer(acct, { roomId: ROOM_A });
    expect((await register(acct.cookie, registration(makeIdentity(), ROOM_A))).status).toBe(200);
    expect((await readDirectory(a)).browsers).toHaveLength(1);

    expect((await logoutRoute.POST(jsonPost("/api/v1/account/logout", {}, { cookie: acct.cookie }))).status).toBe(200);
    expect((await readDirectory(a)).browsers).toEqual([]);
  });

  it("a failing extra never breaks the directory: browsers that cannot be read are an empty list — and the answer says so, so an app keeps the list it had", async () => {
    const acct = await createAccount("dir-unreadable");
    const a = await computer(acct, { roomId: ROOM_A });
    const b = await computer(acct, { roomId: ROOM_A });
    expect((await register(acct.cookie, registration(makeIdentity(), ROOM_A))).status).toBe(200);
    const whole = await readDirectory(a);
    expect(whole.browsers).toHaveLength(1);
    expect(whole.browsersReadable).toBe(true);

    // One failed read is not "every browser signed out": a browser put out
    // of the room cannot seat itself again, so the app reads false here as
    // "not read" and keeps its list.
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(rig.store, "listAccountBrowsers").mockRejectedValue(new Error('column "chat_peer_id" does not exist'));
    const still = await readDirectory(a);
    expect(still).toEqual({ ...whole, browsers: [], browsersReadable: false });
    expect(still.machines.map((m) => m.installationId).sort()).toEqual([a.installationId, b.installationId].sort());
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("account_browsers_unreadable"));
    vi.restoreAllMocks();
    const again = await readDirectory(a);
    expect(again.browsers).toHaveLength(1);
    expect(again.browsersReadable).toBe(true);
  });
});

// ---------------------------------------------------------------------------

describe("the registration ends with its session", () => {
  /** An account with a computer in room A and a browser registered for it. */
  async function registeredBrowser(userName: string): Promise<{ acct: Account; a: SignedIn; peerId: string }> {
    const acct = await createAccount(userName);
    const a = await computer(acct, { roomId: ROOM_A });
    const browser = makeIdentity();
    expect((await register(acct.cookie, registration(browser, ROOM_A))).status).toBe(200);
    expect((await readDirectory(a)).browsers.map((entry) => entry.peerId)).toEqual([browser.peerId]);
    return { acct, a, peerId: browser.peerId };
  }

  /** The registration is gone with the session — from the store, and from
   *  the website, whose session answers 401. What a machine still signed in
   *  sees of it is asserted where there is one. */
  async function gone(acct: Account): Promise<void> {
    expect(await rig.store.browserIdentityOf(acct.token, rig.ctx.now())).toBeNull();
    expect(await rig.store.listAccountBrowsers(acct.userId, ROOM_A, rig.ctx.now())).toEqual([]);
    const res = await session({ cookie: acct.cookie });
    expect(res.status).toBe(401);
    expect(await errorCode(res)).toBe("unauthorized");
  }

  it("sign-out", async () => {
    const { acct, a } = await registeredBrowser("end-logout");
    expect((await logoutRoute.POST(jsonPost("/api/v1/account/logout", {}, { cookie: acct.cookie }))).status).toBe(200);
    await gone(acct);
    expect((await readDirectory(a)).browsers).toEqual([]);
  });

  it("sign out everywhere — and only this account's browsers", async () => {
    const { acct, a } = await registeredBrowser("end-everywhere");
    // Another account's browser, registered for the same room id.
    const other = await createAccount("end-other");
    expect((await register(other.cookie, registration(makeIdentity(), ROOM_A))).status).toBe(200);
    const otherMachine = await computer(other, { roomId: ROOM_A });

    const res = await revokeAllRoute.POST(jsonPost("/api/v1/account/sessions/revoke-all", {}, { cookie: acct.cookie }));
    expect(res.status).toBe(200);
    await gone(acct);
    expect((await readDirectory(a)).browsers).toEqual([]);
    expect((await readDirectory(otherMachine)).browsers).toHaveLength(1);
  });

  it("an admin password reset", async () => {
    rig = makeRig({ accountSignupOpen: true, adminToken: "test-admin-token" });
    hub = new MemoryHubStore(rig.ctx.now);
    setHubStore(hub);
    const { acct, a } = await registeredBrowser("end-reset");

    const res = await resetRoute.POST(
      jsonPost(
        "/api/v1/admin/account/reset-password",
        { userName: acct.userName, newPassword: "A-Fresh-Password-7!" },
        { "x-msp-admin": "test-admin-token", "x-forwarded-for": nextIp() },
      ),
    );
    expect(res.status).toBe(200);
    await gone(acct);
    // The reset also ended every device of the account (ADR-046, review
    // S1): the machine is signed out with the browser, so no machine
    // directory is left to list it — its own request is a stranger's now.
    expect((await askDirectory(a)).status).toBe(401);
  });

  it("and by ageing: a session past its expiry lists no browser, though its row is still there", async () => {
    const { acct, a } = await registeredBrowser("end-expire");
    // The row outlives the session (the prune keeps a tombstone per user).
    rig.advance(USER_SESSION_TTL_MS + 1);
    expect(await rig.store.getUserSession(acct.token)).not.toBeNull();
    await gone(acct);
    expect((await readDirectory(a)).browsers).toEqual([]);
  });
});

// ---------------------------------------------------------------------------

describe("the store keeps one identity on one session", () => {
  /** A registration written straight through the store. */
  function written(token: string, peerId: string, name: string, roomId: string) {
    return {
      token,
      peerId,
      publicKeyB64: "K".repeat(48),
      name,
      roomId,
      proofAt: rig.ctx.now(),
      proofSigB64: "S".repeat(86),
      now: rig.ctx.now(),
    };
  }

  it("registerBrowserIdentity: liveness is the FIRST step — an unknown session, or one past its expiry, is session_gone and writes nothing, the peer id it names included", async () => {
    // The order is the point, as it is PgStore's three statements': nothing
    // is cleared for a session that is not live. Were the clear to come
    // first, the holder below would lose its identity to a dead session.
    const acct = await createAccount("store-gate");

    // Unknown.
    expect(await rig.store.registerBrowserIdentity(written("f".repeat(64), peer("a"), "Nobody", ROOM_A))).toBe("session_gone");

    // A holder whose session outlives the account's first one by a day.
    const day = 24 * 60 * 60 * 1000;
    rig.advance(day);
    const holder = await anotherSession(acct);
    expect(await rig.store.registerBrowserIdentity(written(holder, peer("a"), "Holder", ROOM_A))).toBe("registered");

    // The first session, past its expiry — the holder's is a day from it:
    // refused, though it names the holder's peer id, which a taken
    // registration would have cleared.
    rig.advance(USER_SESSION_TTL_MS - day + 1);
    expect((await rig.store.getUserSession(acct.token))!.expiresAt).toBeLessThanOrEqual(rig.ctx.now());
    expect((await rig.store.getUserSession(holder))!.expiresAt).toBeGreaterThan(rig.ctx.now());
    expect(await rig.store.registerBrowserIdentity(written(acct.token, peer("a"), "Late", ROOM_A))).toBe("session_gone");
    expect((await rig.store.browserIdentityOf(holder, rig.ctx.now()))?.name).toBe("Holder");
    expect((await rig.store.listAccountBrowsers(acct.userId, ROOM_A, rig.ctx.now())).map((b) => b.name)).toEqual(["Holder"]);
  });

  it("registerBrowserIdentity: two registrations of one peer id started together end with ONE holder — this store has no 'same instant', and never answers identity_taken", async () => {
    const acct = await createAccount("store-together");
    const tokens = [acct.token, await anotherSession(acct), await anotherSession(acct)];

    // Started together, the same peer id under three sessions: each is one
    // synchronous step, so they simply follow one another — all three are
    // registered, and the last one made holds the identity. (Postgres, where
    // two can reach the table in the same instant, answers the second one
    // identity_taken: tests/account-browser-server-pg.test.ts.)
    const answers = await Promise.all(
      tokens.map((token, i) => rig.store.registerBrowserIdentity(written(token, peer("z"), `Tab ${i}`, ROOM_A))),
    );
    expect(answers).toEqual(["registered", "registered", "registered"]);
    const holders = await Promise.all(tokens.map((token) => rig.store.browserIdentityOf(token, rig.ctx.now())));
    expect(holders.filter((b) => b !== null)).toHaveLength(1);
    expect(holders.filter((b) => b !== null).map((b) => b!.name)).toEqual(["Tab 2"]);
    expect((await rig.store.listAccountBrowsers(acct.userId, ROOM_A, rig.ctx.now())).map((b) => b.name)).toEqual(["Tab 2"]);
  });

  it("listAccountBrowsers: the user's live sessions registered for that room — the most recently seen first, then by session", async () => {
    const acct = await createAccount("store-list");
    const other = await createAccount("store-other");
    const tokens = [acct.token, await anotherSession(acct), await anotherSession(acct)];

    // Three sessions: two browsers for room A, one for room B.
    const firstAt = rig.ctx.now();
    expect(await rig.store.registerBrowserIdentity(written(tokens[0]!, peer("a"), "One", ROOM_A))).toBe("registered");
    rig.advance(1000);
    expect(await rig.store.registerBrowserIdentity(written(tokens[1]!, peer("b"), "Two", ROOM_A))).toBe("registered");
    rig.advance(1000);
    expect(await rig.store.registerBrowserIdentity(written(tokens[2]!, peer("c"), "Three", ROOM_B))).toBe("registered");

    const roomA = await rig.store.listAccountBrowsers(acct.userId, ROOM_A, rig.ctx.now());
    expect(roomA.map((b) => b.name)).toEqual(["Two", "One"]);
    expect(roomA[1]).toEqual({
      peerId: peer("a"),
      publicKeyB64: "K".repeat(48),
      name: "One",
      roomId: ROOM_A,
      proofAt: firstAt,
      proofSigB64: "S".repeat(86),
      seenAt: firstAt,
      expiresAt: (await rig.store.getUserSession(tokens[0]!))!.expiresAt,
    });
    // Not this room, not this user.
    expect((await rig.store.listAccountBrowsers(acct.userId, ROOM_B, rig.ctx.now())).map((b) => b.name)).toEqual(["Three"]);
    expect(await rig.store.listAccountBrowsers(other.userId, ROOM_A, rig.ctx.now())).toEqual([]);

    // Seen at the same moment: by session, so both stores say the same order.
    // (Both stamps are a minute old by then, so both reads do write.)
    rig.advance(BROWSER_SEEN_STAMP_MS);
    const both = await Promise.all([
      rig.store.browserIdentityOf(tokens[0]!, rig.ctx.now()),
      rig.store.browserIdentityOf(tokens[1]!, rig.ctx.now()),
    ]);
    expect(both.map((b) => b?.seenAt)).toEqual([rig.ctx.now(), rig.ctx.now()]);
    const bySession = [tokens[0]!, tokens[1]!].sort();
    const tied = await rig.store.listAccountBrowsers(acct.userId, ROOM_A, rig.ctx.now());
    expect(tied.map((b) => (b.name === "One" ? tokens[0]! : tokens[1]!))).toEqual(bySession);
  });

  it("browserIdentityOf: null without an identity or for a session past its expiry; the seen-stamp moves only once a minute", async () => {
    const acct = await createAccount("store-seen");
    expect(await rig.store.browserIdentityOf(acct.token, rig.ctx.now())).toBeNull();

    const at = rig.ctx.now();
    expect(await rig.store.registerBrowserIdentity(written(acct.token, peer("a"), "Seen", ROOM_A))).toBe("registered");
    // Half a minute on: read, and the stamp is not a minute old — not written.
    rig.advance(30_000);
    expect(await rig.store.browserIdentityOf(acct.token, rig.ctx.now())).toMatchObject({ peerId: peer("a"), seenAt: at });
    // A minute old: moved to the moment of the read...
    rig.advance(30_000);
    expect(await rig.store.browserIdentityOf(acct.token, rig.ctx.now())).toMatchObject({ peerId: peer("a"), seenAt: at + 60_000 });
    // ...and not again the next instant.
    rig.advance(1);
    expect(await rig.store.browserIdentityOf(acct.token, rig.ctx.now())).toMatchObject({ peerId: peer("a"), seenAt: at + 60_000 });

    rig.advance(USER_SESSION_TTL_MS);
    expect(await rig.store.browserIdentityOf(acct.token, rig.ctx.now())).toBeNull();
  });

  it("browserSeenStampIsDue: a stamp is due when it is a minute old or was never written — the rule both stores write by", () => {
    const now = rig.ctx.now();
    expect(browserSeenStampIsDue(null, now)).toBe(true);
    expect(browserSeenStampIsDue(now - (BROWSER_SEEN_STAMP_MS - 1), now)).toBe(false);
    expect(browserSeenStampIsDue(now - BROWSER_SEEN_STAMP_MS, now)).toBe(true);
    expect(browserSeenStampIsDue(now - (BROWSER_SEEN_STAMP_MS + 1), now)).toBe(true);
    expect(browserSeenStampIsDue(now, now)).toBe(false);
  });
});
