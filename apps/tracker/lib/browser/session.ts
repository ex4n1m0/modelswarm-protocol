// The account's browser session, as the server answers it: who is signed
// in, the account's room, this browser's registration there, who hosts the
// room's chat, and the account's computers with the chat identity each
// proves. Read strictly — everything the browser admits from the network is
// gated on this list, so a list that is not understood is no list.
//
//   GET  /api/v1/account/browser/session   (the msw_session cookie)
//        { userName, roomSuffix, browser, roomHost, machines }
//   POST /api/v1/account/browser/register  { peerId, publicKeyB64, name,
//        roomId, tsMs, sigB64 } — the chat key's Ed25519 signature over
//        "DeepMulti-browser-own-v1|<peerId>|<roomId>|<tsMs>", URL-safe base64.
//
// A website session is never given the account's whole room id: the session
// answers its LAST EIGHT characters (`roomSuffix`), and the browser derives
// the room itself from the password. The suffix is a cross-check and nothing
// else — `roomMatchesSuffix` — and the room id the browser registers under is
// always its own.
//
// The browser is never a row of `machines`: that list is the account's
// computers, and this page offers nothing local.

import { b64, isPeerId, unStdB64, utf8, type FetchLike, type SiteClock } from "./protocol";
import type { ChatIdentity } from "./identity";

export const BROWSER_REGISTER_PATH = "/api/v1/account/browser/register";
export const BROWSER_SESSION_PATH = "/api/v1/account/browser/session";
/** The account's sign-out (app/api/v1/account/logout): a JSON body of any
 *  shape is required, and the session's cookie goes with the answer. */
export const ACCOUNT_LOGOUT_PATH = "/api/v1/account/logout";
export const BROWSER_OWN_PREFIX = "DeepMulti-browser-own-v1";

/** What a browser's registration is signed over (the server's contract). */
export function browserOwnMessage(peerId: string, roomId: string, tsMs: number): Uint8Array {
  return utf8(`${BROWSER_OWN_PREFIX}|${peerId}|${roomId}|${tsMs}`);
}

/** A chat identity as the account server takes it (swarm.rs
 *  `is_chat_peer_id`): a libp2p Ed25519 peer id — `12D3KooW` and 44 base58
 *  characters without 0, O, I, l — AND one whose key can be read back. */
export function isChatPeerId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length === 52 &&
    value.startsWith("12D3KooW") &&
    /^[1-9A-HJ-NP-Za-km-z]+$/.test(value) &&
    isPeerId(value)
  );
}

/** Its proof (swarm.rs `is_chat_peer_proof`): an Ed25519 signature as
 *  standard base64 — 88 characters ending in "==". */
export function isChatPeerProof(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length === 88 &&
    value.endsWith("==") &&
    /^[A-Za-z0-9+/=]+$/.test(value) &&
    unStdB64(value)?.length === 64
  );
}

export interface MachineInfo {
  installationId: string;
  /** The account's word for the computer; null until it has one. */
  label: string | null;
  online: boolean;
  /** The chat identity it proves in this room — null when it names none, or one of no shape. */
  chatPeerId: string | null;
  /** That identity's signature over "DeepMulti-chat-own-v1|" + its installation id — null when absent or of no shape. */
  chatPeerProof: string | null;
  appVersion: string | null;
}

export interface BrowserRecord {
  peerId: string;
  publicKeyB64: string;
  name: string;
  expiresAtMs: number;
}

export interface RoomHost {
  peerId: string;
  publicKeyB64: string;
}

export interface BrowserSession {
  userName: string;
  /** The last eight characters of the account's room as the server knows it
   *  — never the whole id (the session route). A cross-check only, by
   *  `roomMatchesSuffix`: the browser uses the room it derived itself. Null
   *  while no computer of the account is in a room: then nothing is
   *  cross-checked, and the browser goes on under its own room. */
  roomSuffix: string | null;
  browser: BrowserRecord | null;
  roomHost: RoomHost | null;
  machines: MachineInfo[];
}

/** What a browser is called in the room and in its registration: the
 *  account's user name, said to be a browser's — one line of at most 32
 *  characters (the register route's rule for a name), so a long user name is
 *  cut before the word "browser" is. */
export function browserName(userName: string): string {
  const suffix = "(browser)";
  const chars = Array.from(userName.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, "")).slice(0, 32);
  const base = (
    chars.length + suffix.length + 1 <= 32 ? chars.join("") : `${chars.slice(0, 32 - suffix.length - 2).join("")}…`
  ).trim();
  return base ? `${base} ${suffix}` : suffix;
}

const asObject = (v: unknown): Record<string, unknown> | null =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const asString = (v: unknown): string | null => (typeof v === "string" ? v : null);
/** null or absent — or a string; `undefined` for anything else (a label that
 *  is a number is not "no label": it is not the shape). */
const asStringOrNull = (v: unknown): string | null | undefined =>
  v === null || v === undefined ? null : typeof v === "string" ? v : undefined;
const asU64 = (v: unknown): number | null =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;

/** The session answer, or null for anything that is not exactly this shape. */
export function parseSession(value: unknown): BrowserSession | null {
  const o = asObject(value);
  if (!o) return null;
  const userName = asString(o.userName);
  if (userName === null || userName.length === 0) return null;
  // The room's last eight characters, or null — the key is always there by
  // the route's word. Anything else (another length, another case, no key at
  // all) is not the shape: a missing suffix would cross nothing.
  let roomSuffix: string | null = null;
  if (o.roomSuffix !== null) {
    if (typeof o.roomSuffix !== "string" || !/^[0-9a-f]{8}$/.test(o.roomSuffix)) return null;
    roomSuffix = o.roomSuffix;
  }

  let browser: BrowserRecord | null = null;
  if (o.browser !== null && o.browser !== undefined) {
    const b = asObject(o.browser);
    if (!b) return null;
    const peerId = asString(b.peerId);
    const publicKeyB64 = asString(b.publicKeyB64);
    const name = asString(b.name);
    const expiresAtMs = asU64(b.expiresAtMs);
    if (peerId === null || publicKeyB64 === null || name === null || expiresAtMs === null) return null;
    browser = { peerId, publicKeyB64, name, expiresAtMs };
  }

  let roomHost: RoomHost | null = null;
  if (o.roomHost !== null && o.roomHost !== undefined) {
    const h = asObject(o.roomHost);
    if (!h) return null;
    const peerId = asString(h.peerId);
    const publicKeyB64 = asString(h.publicKeyB64);
    if (peerId === null || publicKeyB64 === null) return null;
    roomHost = { peerId, publicKeyB64 };
  }

  if (!Array.isArray(o.machines)) return null;
  const machines: MachineInfo[] = [];
  for (const entry of o.machines) {
    const m = asObject(entry);
    if (!m) return null;
    const installationId = asString(m.installationId);
    if (installationId === null || installationId.length === 0) return null;
    const label = asStringOrNull(m.label);
    if (label === undefined || typeof m.online !== "boolean") return null;
    const appVersion = asStringOrNull(m.appVersion);
    if (appVersion === undefined) return null;
    // A chat identity or proof of no shape is as none: nothing is ever
    // gated on a value this reader does not understand whole.
    machines.push({
      installationId,
      label,
      online: m.online,
      chatPeerId: isChatPeerId(m.chatPeerId) ? m.chatPeerId : null,
      chatPeerProof: isChatPeerProof(m.chatPeerProof) ? m.chatPeerProof : null,
      appVersion,
    });
  }
  return { userName, roomSuffix, browser, roomHost, machines };
}

/** The one use of the account's word about the room: the room this browser
 *  derived ITSELF must end with the eight characters the session names. A
 *  null suffix (no computer of the account is in a room) crosses nothing and
 *  lets the browser go on. */
export function roomMatchesSuffix(roomHex: string, roomSuffix: string | null): boolean {
  return roomSuffix === null || (roomHex.length === 32 && roomHex.endsWith(roomSuffix));
}

/** What a computer is called: the account's word for it, else the first
 *  characters of its installation id (MachinesRail `machinesFromAccount`). */
export function machineName(machine: { installationId: string; label: string | null }): string {
  const label = machine.label?.trim();
  return label ? label : `${machine.installationId.slice(0, 8)}…`;
}

/** The session routes as the node talks to them. `0` is "no answer". */
export interface SessionTransport {
  /** The session answer now; `session` is null unless the status is 200 and the answer parsed. */
  fetch(): Promise<{ status: number; session: BrowserSession | null }>;
  /** Register this browser under its chat key. */
  register(): Promise<number>;
}

/** The session answer now — what `SessionTransport.fetch` does, and what the
 *  page reads first (before it has a room to register for). An answer that
 *  carries the site's `Date` sets `clock` (if one is given) — the
 *  registration behind it is stamped on that time, not on a device's that
 *  may be off. */
export async function fetchSession(fetchImpl: FetchLike, clock?: SiteClock): Promise<{ status: number; session: BrowserSession | null }> {
  let status = 0;
  let text = "";
  try {
    const res = await fetchImpl(BROWSER_SESSION_PATH, { method: "GET", credentials: "same-origin", cache: "no-store" });
    status = res.status;
    if (clock) clock.note(res);
    text = await res.text();
  } catch {
    return { status: 0, session: null };
  }
  if (status !== 200) return { status, session: null };
  try {
    const session = parseSession(JSON.parse(text));
    return { status: session ? 200 : 0, session };
  } catch {
    return { status: 0, session: null };
  }
}

/** What the account answered to a registration: its status, and — when it
 *  refused — the error envelope's code (`stale_timestamp` is this device's
 *  clock: the proof's time is ten minutes from the account's, at the most). */
export interface RegisterAnswer {
  status: number;
  code: string | null;
}

const notAnswered: RegisterAnswer = { status: 0, code: null };

/** Register this browser on the signed-in session under its chat key: the
 *  body carries the browser's OWN room id and a signature over the server's
 *  words (lib/browser/session top). `0`: nobody answered. The proof's time
 *  is the site's own when a `clock` is given (the account takes ten
 *  minutes's difference at the most). */
export async function registerBrowser(deps: {
  fetchImpl: FetchLike;
  identity: ChatIdentity;
  name: string;
  roomId: string;
  now: () => number;
  clock?: SiteClock;
}): Promise<RegisterAnswer> {
  const tsMs = deps.clock ? deps.clock.stamp() : Math.floor(deps.now());
  const body = JSON.stringify({
    peerId: deps.identity.peerId,
    publicKeyB64: deps.identity.publicKeyB64,
    name: deps.name,
    roomId: deps.roomId,
    tsMs,
    sigB64: b64(deps.identity.sign(browserOwnMessage(deps.identity.peerId, deps.roomId, tsMs))),
  });
  let res: Response;
  let text: string;
  try {
    res = await deps.fetchImpl(BROWSER_REGISTER_PATH, {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: { "content-type": "application/json" },
      body,
    });
    text = await res.text();
  } catch {
    return notAnswered;
  }
  if (res.ok) return { status: res.status, code: null };
  let code: string | null = null;
  try {
    const parsed = JSON.parse(text) as { error?: { code?: unknown } } | null;
    code = typeof parsed?.error?.code === "string" ? parsed.error.code : null;
  } catch {
    code = null; // refused with no envelope to read
  }
  return { status: res.status, code };
}

/** The real transport: same-origin fetch with the session cookie and JSON
 *  bodies — as the /account pages call the account APIs. A call that cannot
 *  complete (refused, offline) is `0`; an answer that is not the session's
 *  shape is `0` too: it is no answer this browser can act on. */
export function createSessionTransport(deps: {
  fetchImpl: FetchLike;
  identity: ChatIdentity;
  name: string;
  roomId: string;
  now: () => number;
  /** The site's time, once it said it: every call's answer sets it right. */
  clock?: SiteClock;
}): SessionTransport {
  return {
    fetch: () => fetchSession(deps.fetchImpl, deps.clock),
    register: async () => (await registerBrowser(deps)).status,
  };
}
