// The remote page's start (lib/browser/start.ts) on an injected fetch, clock
// and room derivation: what it asks of the site, in what order, with what in
// the registration's body — and why it stopped, each cause in a sentence of
// its own, with nobody left signed in and no key left behind.
//
// No real password, key or account is in this file: the identity is a fixed
// seed, and the room is made up (the derivation is the test's own).

import { describe, expect, it } from "vitest";
import { ed25519PublicKey, ed25519Verify } from "@/lib/browser/ed25519";
import { identityFromSeed } from "@/lib/browser/identity";
import { ROOM_MISMATCH } from "@/lib/browser/node";
import { unb64, type FetchLike } from "@/lib/browser/protocol";
import {
  ACCOUNT_LOGOUT_PATH,
  BROWSER_REGISTER_PATH,
  BROWSER_SESSION_PATH,
  browserOwnMessage,
  type BrowserSession,
} from "@/lib/browser/session";
import { begin, logoutOnSite, startSentence, type DeriveRoom, type StartStep } from "@/lib/browser/start";

/** 2026-12-27T12:00:00Z. */
const T0 = Date.UTC(2026, 11, 27, 12, 0, 0);
/** A room of this browser's own: 32 hex characters. */
const ROOM = "0123456789abcdef0123456789abcdef";
const SUFFIX = ROOM.slice(-8);

const SEED = new Uint8Array(32).fill(9);
const identity = identityFromSeed(SEED);

const json = (value: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json", ...headers } });

const sessionAnswer = (over: Partial<BrowserSession> = {}): BrowserSession => ({
  userName: "fleetowner",
  roomSuffix: SUFFIX,
  browser: null,
  roomHost: null,
  machines: [],
  ...over,
});

interface Call {
  path: string;
  method: string;
  init: RequestInit | undefined;
}

interface SiteScript {
  /** What the session route answers on its n-th read. May throw, as a network would. */
  session?: (read: number) => Response;
  /** What the register route answers. May throw. */
  register?: () => Response;
  /** What the logout route answers. May throw; 200 by default. */
  logout?: () => Response;
}

/** The site as a test scripts it, and every call the browser made of it. */
function site(script: SiteScript = {}): {
  fetchImpl: FetchLike;
  calls: Call[];
  registrations: () => number;
  logouts: () => number;
} {
  const calls: Call[] = [];
  let reads = 0;
  const fetchImpl: FetchLike = async (path, init) => {
    calls.push({ path, method: init?.method ?? "GET", init });
    if (path === BROWSER_SESSION_PATH) return (script.session ?? ((): Response => json(sessionAnswer())))(++reads);
    if (path === BROWSER_REGISTER_PATH) return (script.register ?? ((): Response => json({ ok: true })))();
    if (path === ACCOUNT_LOGOUT_PATH) return (script.logout ?? ((): Response => json({ ok: true })))();
    return json({ ok: true });
  };
  return {
    fetchImpl,
    calls,
    registrations: () => calls.filter((c) => c.path === BROWSER_REGISTER_PATH).length,
    logouts: () => calls.filter((c) => c.path === ACCOUNT_LOGOUT_PATH).length,
  };
}

/** A quick stand-in for the room's derivation: it says what it was asked, and can be made to fail. */
function derivation(fails = false): { derive: DeriveRoom; gk: Uint8Array; asked: [string, string][] } {
  const gk = new Uint8Array(32).fill(0x5a);
  const asked: [string, string][] = [];
  return {
    gk,
    asked,
    derive: async (password, userName) => {
      asked.push([password, userName]);
      if (fails) throw new Error("no Argon2 in a test");
      return { effectiveGk: gk, roomHex: ROOM };
    },
  };
}

/** A start on the scripted site; the password is no real one. */
function attempt(theSite: ReturnType<typeof site>, derive: DeriveRoom, progress?: (step: StartStep) => void) {
  return begin({ password: "not a real password", identity, fetchImpl: theSite.fetchImpl, now: () => T0, derive, progress });
}

/** A start that stopped: why, in the node's word and the page's sentence — with the site's calls behind it. */
async function stopped(script: SiteScript, fails = false) {
  const theSite = site(script);
  const d = derivation(fails);
  const result = await attempt(theSite, d.derive);
  if (result.ok) throw new Error("the start went on");
  return { problem: result.problem, sentence: startSentence(result.problem), ended: result.ended, site: theSite, gk: d.gk };
}

describe("the start", () => {
  it("reads the account, derives the room from the password, registers this browser under its chat key, and reads the account again", async () => {
    const registered = sessionAnswer({
      browser: { peerId: identity.peerId, publicKeyB64: identity.publicKeyB64, name: "fleetowner (browser)", expiresAtMs: T0 + 86_400_000 },
      machines: [{ installationId: "inst-alpha", label: "Alpha", online: true, chatPeerId: null, chatPeerProof: null, appVersion: "0.21.0" }],
    });
    const theSite = site({ session: (read) => json(read === 1 ? sessionAnswer() : registered) });
    const d = derivation();
    const steps: StartStep[] = [];
    const result = await attempt(theSite, d.derive, (step) => void steps.push(step));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.session).toEqual(registered); // the account's word AFTER the registration
    expect(theSite.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      `GET ${BROWSER_SESSION_PATH}`,
      `POST ${BROWSER_REGISTER_PATH}`,
      `GET ${BROWSER_SESSION_PATH}`,
    ]);
    expect(steps).toEqual(["session", "key", "register"]);
    expect(d.asked).toEqual([["not a real password", "fleetowner"]]);
    // Every call carries the session's cookie, and nothing is cached.
    for (const call of theSite.calls) expect(call.init).toMatchObject({ credentials: "same-origin", cache: "no-store" });
    // The registration's body is the server's contract, signed over the server's words.
    const body = JSON.parse(theSite.calls[1]?.init?.body as string);
    expect(body).toEqual({ peerId: identity.peerId, publicKeyB64: identity.publicKeyB64, name: "fleetowner (browser)", roomId: ROOM, tsMs: T0, sigB64: body.sigB64 });
    expect(ed25519Verify(unb64(body.sigB64 as string), browserOwnMessage(identity.peerId, ROOM, T0), ed25519PublicKey(SEED))).toBe(true);
    // The key it derived is the node's to hold: not wiped here, and nobody is signed out.
    expect(Array.from(result.room.effectiveGk).some((byte) => byte !== 0)).toBe(true);
    expect(theSite.logouts()).toBe(0);
  });

  it("a registration the account answers 409 `identity_taken` — the race it calls retryable, nothing written — is no end: the start goes on, and the node registers again behind it", async () => {
    const theSite = site({ register: () => json({ error: { code: "identity_taken" } }, 409) });
    const result = await attempt(theSite, derivation().derive);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // The session it adopts carries no record of this browser: the node's own rule (lib/browser/node.ts) registers again at once.
    expect(result.session.browser).toBeNull();
    expect(theSite.logouts()).toBe(0);
    expect(theSite.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      `GET ${BROWSER_SESSION_PATH}`,
      `POST ${BROWSER_REGISTER_PATH}`,
      `GET ${BROWSER_SESSION_PATH}`,
    ]);
  });

  it("the registration's time is the SITE's, read off its answer: a device clock five minutes off registers all the same", async () => {
    const theSite = site({ session: () => json(sessionAnswer(), 200, { date: new Date(T0 - 5 * 60_000).toUTCString() }) });
    const result = await attempt(theSite, derivation().derive);
    expect(result.ok).toBe(true);
    const body = JSON.parse(theSite.calls[1]?.init?.body as string);
    expect(body.tsMs).toBe(T0 - 5 * 60_000);
    expect(ed25519Verify(unb64(body.sigB64 as string), browserOwnMessage(identity.peerId, ROOM, T0 - 5 * 60_000), ed25519PublicKey(SEED))).toBe(true);
  });

  it("each cause is said in a sentence of its own — and ends the site's session: nobody is left signed in behind it", async () => {
    const cases = {
      network: await stopped({ session: () => { throw new TypeError("network refused"); } }),
      sessionRefused: await stopped({ session: () => json({ error: { code: "x" } }, 500) }),
      unkept: await stopped({ session: () => json({ error: { code: "unauthorized" } }, 401) }),
      key: await stopped({}, true),
      room: await stopped({ session: () => json(sessionAnswer({ roomSuffix: "00000000" })) }),
      wait: await stopped({ register: () => json({ error: { code: "rate_limited" } }, 429) }),
      clock: await stopped({ register: () => json({ error: { code: "stale_timestamp" } }, 400) }),
      registerRefused: await stopped({ register: () => json({ error: { code: "forbidden" } }, 403) }),
      registerUnanswered: await stopped({ register: () => { throw new TypeError("network refused"); } }),
    };
    const sentences: Record<string, string> = {
      network: "The site did not answer — check this device's connection, then try again.",
      sessionRefused: "The account did not answer this browser's session request (500).",
      unkept: "The account did not keep the sign-in — try again.",
      key: "This browser could not derive the room's key — it needs a current browser.",
      room: ROOM_MISMATCH,
      wait: "The site asked this browser to wait a minute before it registers again — then sign in again.",
      clock: "This device's clock is off — the site refused this browser's registration. Set the clock, then try again.",
      registerRefused: "The account did not take this browser's registration (403).",
      registerUnanswered: "The site did not answer — check this device's connection, then try again.",
    };
    for (const [name, outcome] of Object.entries(cases)) {
      expect(outcome.sentence, name).toBe(sentences[name]);
      // Signed out behind it, once — the last call the start made — and the
      // site said so (this site answers every logout 200).
      expect(outcome.site.logouts(), name).toBe(1);
      expect(outcome.ended, name).toBe(true);
      const last = outcome.site.calls.at(-1);
      expect([last?.method, last?.path, last?.init?.keepalive], name).toEqual(["POST", ACCOUNT_LOGOUT_PATH, true]);
    }
    expect(new Set(Object.values(sentences)).size).toBe(8); // one sentence per cause (two causes share the network's)
    // Nothing was registered where the account's word could not be had, or the room was another's.
    for (const name of ["network", "sessionRefused", "unkept", "key", "room"]) expect(cases[name as keyof typeof cases].site.registrations(), name).toBe(0);
    // Where a key was derived and the start stopped all the same, it is wiped.
    for (const name of ["room", "wait", "clock", "registerRefused", "registerUnanswered"]) {
      expect(Array.from(cases[name as keyof typeof cases].gk).every((byte) => byte === 0), name).toBe(true);
    }
  });

  it("ends the site's session with a JSON body, as the logout route requires — and says whether the site confirmed it", async () => {
    const calls: Call[] = [];
    let answer: "refused" | "ended" | "none" | "down" = "refused";
    const fetchImpl: FetchLike = async (path, init) => {
      calls.push({ path, method: init?.method ?? "GET", init });
      if (answer === "refused") throw new TypeError("offline");
      if (answer === "none") return json({ error: { code: "unauthorized" } }, 401);
      if (answer === "down") return json({ error: { code: "x" } }, 503);
      return json({ ok: true });
    };
    // A network that refuses is no error — and it is no sign-out either: the
    // page must not show a sign-in form behind a session that still stands.
    expect(await logoutOnSite(fetchImpl)).toBe(false);
    answer = "ended";
    expect(await logoutOnSite(fetchImpl)).toBe(true);
    answer = "none";
    expect(await logoutOnSite(fetchImpl)).toBe(true); // nothing left to log out (the route's own word)
    answer = "down";
    expect(await logoutOnSite(fetchImpl)).toBe(false);
    expect(calls.map((c) => [c.method, c.path])).toEqual([
      ["POST", ACCOUNT_LOGOUT_PATH],
      ["POST", ACCOUNT_LOGOUT_PATH],
      ["POST", ACCOUNT_LOGOUT_PATH],
      ["POST", ACCOUNT_LOGOUT_PATH],
    ]);
    expect(calls[1]?.init).toMatchObject({ method: "POST", credentials: "same-origin", cache: "no-store", keepalive: true, body: "{}" });
  });

  it("a start that stopped while the site could not be asked to end the session says so: `ended` is false, and the sentence stands", async () => {
    const theSite = site({
      session: () => { throw new TypeError("network refused"); },
      logout: () => { throw new TypeError("network refused"); },
    });
    const result = await attempt(theSite, derivation().derive);
    expect(result).toMatchObject({ ok: false, problem: { kind: "network" }, ended: false });
    expect(theSite.logouts()).toBe(1); // asked all the same
  });

  it("a logout the site refuses any other way is not an end either", async () => {
    const theSite = site({ session: () => { throw new TypeError("network refused"); }, logout: () => json({ error: { code: "x" } }, 503) });
    const result = await attempt(theSite, derivation().derive);
    expect(result).toMatchObject({ ok: false, problem: { kind: "network" }, ended: false });
  });
});
