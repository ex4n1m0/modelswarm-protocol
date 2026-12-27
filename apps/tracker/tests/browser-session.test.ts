// The account's browser session as the server answers it (lib/browser/session.ts):
// read strictly — everything the browser admits from the network is gated on
// this list, so a list that is not understood is no list — and the one
// request the browser makes under its chat key. No real password, key or
// account is in this file: the identity is a fixed seed.

import { describe, expect, it } from "vitest";
import { b64, ed25519RawFromProtobuf, peerIdFromPublic, unb64, utf8, type FetchLike } from "@/lib/browser/protocol";
import { ed25519Verify } from "@/lib/browser/ed25519";
import { identityFromSeed } from "@/lib/browser/identity";
import {
  BROWSER_OWN_PREFIX,
  BROWSER_REGISTER_PATH,
  BROWSER_SESSION_PATH,
  browserName,
  browserOwnMessage,
  createSessionTransport,
  isChatPeerId,
  isChatPeerProof,
  machineName,
  parseSession,
  roomMatchesSuffix,
  type BrowserSession,
} from "@/lib/browser/session";

const T = Date.UTC(2026, 11, 27, 12, 0, 0);
const alpha = identityFromSeed(new Uint8Array(32).fill(41));
const beta = identityFromSeed(new Uint8Array(32).fill(42));
/** agent_dm.rs `ownership_proof_of`: standard base64 of the chat key's signature. */
const proofOf = (identity: typeof alpha, installationId: string): string =>
  Buffer.from(identity.sign(utf8(`DeepMulti-chat-own-v1|${installationId}`))).toString("base64");

/** The session route's answer, with everything null that may be. */
const machine = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  installationId: "inst-1",
  label: null,
  online: true,
  chatPeerId: null,
  chatPeerProof: null,
  appVersion: null,
  ...overrides,
});
const answer = (): Record<string, unknown> => ({
  userName: "fleetowner",
  roomSuffix: null,
  browser: null,
  roomHost: null,
  machines: [machine()],
});
const bare = (): BrowserSession => ({
  userName: "fleetowner",
  roomSuffix: null,
  browser: null,
  roomHost: null,
  machines: [
    { installationId: "inst-1", label: null, online: true, chatPeerId: null, chatPeerProof: null, appVersion: null },
  ],
});

describe("the browser session — the answer is read strictly", () => {
  it("the shape with everything null that may be", () => {
    expect(parseSession(answer())).toEqual(bare());
  });

  it("everything filled in, as the routes write it", () => {
    const session = parseSession({
      userName: "fleetowner",
      roomSuffix: "90f5cc6b",
      browser: { peerId: beta.peerId, publicKeyB64: beta.publicKeyB64, name: "fleetowner (browser)", expiresAtMs: T + 1 },
      roomHost: { peerId: alpha.peerId, publicKeyB64: alpha.publicKeyB64 },
      machines: [
        { installationId: "inst-1", label: "Alpha", online: true, chatPeerId: alpha.peerId, chatPeerProof: proofOf(alpha, "inst-1"), appVersion: "0.21.0" },
        { installationId: "inst-2", label: "", online: false, chatPeerId: beta.peerId, chatPeerProof: proofOf(beta, "inst-2"), appVersion: null },
      ],
    });
    expect(session).toEqual({
      userName: "fleetowner",
      roomSuffix: "90f5cc6b",
      browser: { peerId: beta.peerId, publicKeyB64: beta.publicKeyB64, name: "fleetowner (browser)", expiresAtMs: T + 1 },
      roomHost: { peerId: alpha.peerId, publicKeyB64: alpha.publicKeyB64 },
      machines: [
        { installationId: "inst-1", label: "Alpha", online: true, chatPeerId: alpha.peerId, chatPeerProof: proofOf(alpha, "inst-1"), appVersion: "0.21.0" },
        { installationId: "inst-2", label: "", online: false, chatPeerId: beta.peerId, chatPeerProof: proofOf(beta, "inst-2"), appVersion: null },
      ],
    } satisfies BrowserSession);
  });

  it("anything else is no session: the room's suffix above all", () => {
    const refused: [string, unknown][] = [
      ["the suffix of seven characters", { ...answer(), roomSuffix: "19f5cc6" }],
      ["the suffix of nine", { ...answer(), roomSuffix: "90f5cc6b1" }],
      ["the suffix in another case", { ...answer(), roomSuffix: "19F5CC6B" }],
      ["the suffix not hex", { ...answer(), roomSuffix: "19f5cc6z" }],
      ["the suffix a number", { ...answer(), roomSuffix: 42 }],
      ["no suffix key at all (a missing suffix would cross nothing)", (() => {
        const { roomSuffix: _dropped, ...rest } = answer();
        return rest;
      })()],
      ["the WHOLE room id where the suffix belongs", { ...answer(), roomSuffix: "594c1adef834af0a1d3c5e8190f5cc6b" }],
      ["no user name", (() => {
        const { userName: _dropped, ...rest } = answer();
        return rest;
      })()],
      ["an empty user name", { ...answer(), userName: "" }],
      ["machines not a list", { ...answer(), machines: "none" }],
      ["a machine of no id", { ...answer(), machines: [machine({ installationId: "" })] }],
      ["a machine without 'online'", { ...answer(), machines: [Object.assign({}, machine(), { online: undefined })] }],
      ["a machine's label a number", { ...answer(), machines: [machine({ label: 3 })] }],
      ["the browser record not an object", { ...answer(), browser: "yes" }],
      ["the browser record without a name", { ...answer(), browser: { peerId: beta.peerId, publicKeyB64: beta.publicKeyB64, expiresAtMs: T } }],
      ["the host without a key", { ...answer(), roomHost: { peerId: alpha.peerId } }],
      ["not an object", []],
      ["not anything", null],
    ];
    for (const [why, value] of refused) expect(parseSession(value), why).toBeNull();
    expect(parseSession(undefined)).toBeNull();
  });

  it("a chat identity or proof of no shape reads as NONE: nothing is gated on a value this reader does not understand", () => {
    const sessionWith = (fields: Record<string, unknown>): BrowserSession | null => parseSession({ ...answer(), machines: [machine(fields)] });
    expect(sessionWith({ chatPeerId: "12D3KooW" + "A".repeat(43) })?.machines[0]?.chatPeerId).toBeNull(); // 51 characters
    expect(sessionWith({ chatPeerId: "11D3KooW" + alpha.peerId.slice(8) })?.machines[0]?.chatPeerId).toBeNull(); // not the Ed25519 prefix
    expect(sessionWith({ chatPeerId: "12D3KooW0" + alpha.peerId.slice(9) })?.machines[0]?.chatPeerId).toBeNull(); // a character the alphabet lacks
    expect(sessionWith({ chatPeerId: "not a peer id" })?.machines[0]?.chatPeerId).toBeNull();
    expect(sessionWith({ chatPeerId: 7 })?.machines[0]?.chatPeerId).toBeNull();
    expect(sessionWith({ chatPeerId: alpha.peerId })?.machines[0]?.chatPeerId).toBe(alpha.peerId);
    expect(sessionWith({ chatPeerProof: "not a proof" })?.machines[0]?.chatPeerProof).toBeNull();
    expect(sessionWith({ chatPeerProof: proofOf(alpha, "inst-1").slice(0, 86) })?.machines[0]?.chatPeerProof).toBeNull(); // no padding
    expect(sessionWith({ chatPeerProof: proofOf(alpha, "inst-1").replace(/\+/g, "-").replace(/\//g, "_") })?.machines[0]?.chatPeerProof).toBeNull(); // URL-safe is not standard
    expect(sessionWith({ chatPeerProof: proofOf(alpha, "inst-1") })?.machines[0]?.chatPeerProof).toBe(proofOf(alpha, "inst-1"));
  });

  it("isChatPeerId: the Ed25519 peer id's shape AND a key that reads back from it", () => {
    expect(isChatPeerId(alpha.peerId)).toBe(true);
    expect(isChatPeerId("12D3KooW" + "1".repeat(44))).toBe(false); // the shape, but no key behind it
    expect(isChatPeerId(alpha.peerId.toLowerCase())).toBe(false);
    expect(isChatPeerId(null)).toBe(false);
    expect(peerIdFromPublic(ed25519RawFromProtobuf(unb64(alpha.publicKeyB64)))).toBe(alpha.peerId);
  });

  it("isChatPeerProof is the SHAPE alone — 88 characters of standard base64, padded, 64 bytes; whether it PROVES is the node's to check", () => {
    expect(isChatPeerProof(proofOf(alpha, "inst-1"))).toBe(true);
    expect(proofOf(alpha, "inst-1")).toHaveLength(88);
    expect(isChatPeerProof("A".repeat(86) + "==")).toBe(true); // well shaped, and no signature anyone made
    expect(isChatPeerProof(proofOf(alpha, "inst-1") + "=")).toBe(false);
    expect(isChatPeerProof("A".repeat(84) + "AAAA=")).toBe(false);
    expect(isChatPeerProof("A".repeat(87) + "=")).toBe(false); // 64 bytes end in "==", never "="
    expect(isChatPeerProof(88)).toBe(false);
  });
});

describe("the session's word about the room — a cross-check, and nothing else", () => {
  const ROOM = "594c1adef834af0a1d3c5e8190f5cc6b";
  it("no suffix: proceeds", () => {
    expect(roomMatchesSuffix(ROOM, null)).toBe(true);
  });
  it("the browser's OWN room ends with the suffix: proceeds", () => {
    expect(roomMatchesSuffix(ROOM, "90f5cc6b")).toBe(true);
    expect(roomMatchesSuffix(ROOM, ROOM.slice(-8))).toBe(true);
  });
  it("another room's suffix: does not", () => {
    expect(roomMatchesSuffix(ROOM, "00000000")).toBe(false);
    expect(roomMatchesSuffix(ROOM, "594c1ade")).toBe(false); // the FIRST eight characters are not the last
    expect(roomMatchesSuffix(ROOM.slice(0, 31) + "0", "90f5cc6b")).toBe(false);
    expect(roomMatchesSuffix("", "90f5cc6b")).toBe(false);
  });
});

describe("names", () => {
  it("this browser is called by the account's user name, said to be a browser's: one line, at most 32 characters", () => {
    expect(browserName("fleetowner")).toBe("fleetowner (browser)");
    expect(browserName("a".repeat(22))).toBe(`${"a".repeat(22)} (browser)`);
    const cut = browserName("a".repeat(23));
    expect(cut).toBe(`${"a".repeat(21)}… (browser)`);
    expect(Array.from(cut)).toHaveLength(32);
    expect(Array.from(browserName("😀".repeat(40)))).toHaveLength(32);
    expect(browserName("ann\tmarie\n")).toBe("annmarie (browser)");
    expect(browserName("  ")).toBe("(browser)");
    for (const name of ["fleetowner", "a".repeat(60), "x\u2028y", "😀".repeat(40)]) {
      expect(browserName(name)).toMatch(/\(browser\)$/u);
      expect(/[\p{Cc}\p{Zl}\p{Zp}]/u.test(browserName(name))).toBe(false);
      expect(Array.from(browserName(name)).length).toBeLessThanOrEqual(32);
    }
  });

  it("a computer is called by the account's word for it, else by the first characters of its id", () => {
    expect(machineName({ installationId: "abcdef1234567890", label: " Alpha " })).toBe("Alpha");
    expect(machineName({ installationId: "abcdef1234567890", label: null })).toBe("abcdef12…");
    expect(machineName({ installationId: "abcdef1234567890", label: "   " })).toBe("abcdef12…");
  });
});

describe("the browser's session transport", () => {
  interface Call {
    path: string;
    init: RequestInit;
  }
  /** A fetch that remembers what it was asked and answers what it is told. */
  function fakeFetch(status: number, body: string, fail = false): { fetch: FetchLike; calls: Call[] } {
    const calls: Call[] = [];
    return {
      calls,
      fetch: async (input, init) => {
        calls.push({ path: input, init: init ?? {} });
        if (fail) throw new TypeError("network refused");
        return new Response(body, { status, headers: { "content-type": "application/json" } });
      },
    };
  }
  const deps = (fetch: FetchLike) => ({ fetchImpl: fetch, identity: alpha, name: "fleetowner (browser)", roomId: "594c1adef834af0a1d3c5e8190f5cc6b", now: () => T });

  it("the session is asked for with the cookie, never cached; a 200 of the shape is the session", async () => {
    const net = fakeFetch(200, JSON.stringify({ ...answer(), roomSuffix: "90f5cc6b" }));
    const got = await createSessionTransport(deps(net.fetch)).fetch();
    expect(got.status).toBe(200);
    expect(got.session?.roomSuffix).toBe("90f5cc6b");
    expect(at(net.calls, 0).path).toBe(BROWSER_SESSION_PATH);
    expect(at(net.calls, 0).init).toMatchObject({ method: "GET", credentials: "same-origin", cache: "no-store" });
  });

  it("a 401 is the 401: the page goes back to the sign-in", async () => {
    const got = await createSessionTransport(deps(fakeFetch(401, '{"error":"unauthorized"}').fetch)).fetch();
    expect(got).toEqual({ status: 401, session: null });
  });

  it("an answer of no shape, or no answer at all, is 0 — not a session, and not a status to act on", async () => {
    expect(await createSessionTransport(deps(fakeFetch(200, "{\"userName\":\"x\"}").fetch)).fetch()).toEqual({ status: 0, session: null });
    expect(await createSessionTransport(deps(fakeFetch(200, "not json").fetch)).fetch()).toEqual({ status: 0, session: null });
    expect(await createSessionTransport(deps(fakeFetch(500, "", true).fetch)).fetch()).toEqual({ status: 0, session: null });
    expect(await createSessionTransport(deps(fakeFetch(500, "").fetch)).fetch()).toEqual({ status: 500, session: null });
  });

  it("registering: the browser's OWN room id in the body, and a signature by its chat key over the server's words", async () => {
    const net = fakeFetch(200, '{"ok":true}');
    const status = await createSessionTransport(deps(net.fetch)).register();
    expect(status).toBe(200);
    const call = at(net.calls, 0);
    expect(call.path).toBe(BROWSER_REGISTER_PATH);
    expect(call.init).toMatchObject({ method: "POST", credentials: "same-origin", cache: "no-store", headers: { "content-type": "application/json" } });
    const body = JSON.parse(String(call.init.body)) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["name", "peerId", "publicKeyB64", "roomId", "sigB64", "tsMs"]);
    expect(body.peerId).toBe(alpha.peerId);
    expect(body.publicKeyB64).toBe(alpha.publicKeyB64);
    expect(body.publicKeyB64).toHaveLength(48);
    expect(body.name).toBe("fleetowner (browser)");
    expect(body.roomId).toBe("594c1adef834af0a1d3c5e8190f5cc6b"); // whole: the browser's own, never the server's suffix
    expect(body.tsMs).toBe(T);
    // What the server verifies: Ed25519 over "DeepMulti-browser-own-v1|<peerId>|<roomId>|<tsMs>", URL-safe base64, 86 characters.
    const sigB64 = String(body.sigB64);
    expect(sigB64).toHaveLength(86);
    expect(sigB64).toMatch(/^[A-Za-z0-9_-]+$/);
    const message = utf8(`${BROWSER_OWN_PREFIX}|${alpha.peerId}|594c1adef834af0a1d3c5e8190f5cc6b|${T}`);
    expect(browserOwnMessage(alpha.peerId, "594c1adef834af0a1d3c5e8190f5cc6b", T)).toEqual(message);
    expect(ed25519Verify(unb64(sigB64), message, ed25519RawFromProtobuf(unb64(alpha.publicKeyB64)))).toBe(true);
    expect(b64(alpha.sign(message))).toBe(sigB64);
    // A registration the server refuses is its status, for the page to say.
    const refused = fakeFetch(403, '{"error":"forbidden"}');
    expect(await createSessionTransport(deps(refused.fetch)).register()).toBe(403);
  });
});

/** The element at `i`, or the test stops here. */
function at<T>(list: readonly T[] | undefined, index: number): T {
  const value = list?.[index];
  if (value === undefined) throw new Error(`no element ${index}`);
  return value;
}
