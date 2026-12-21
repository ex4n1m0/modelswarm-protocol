// The relay connect-ticket route (POST /api/v1/account/relay/ticket): the
// full DZT1 frame a signed-in account machine receives, and every answer
// around it — 401 for an unsigned request and a bad session, the 404
// unknown_machine for an enrolled-but-never-bound machine, the fail-closed
// 503 {"error":"relay-not-configured"} when the relay environment is
// missing or malformed (deployed before the key is set), the frozen {}
// body, the content-type gate, the 64 KiB cap, and the ordinary
// per-installation rate bucket. Same rig as tests/account-heartbeat.test.ts:
// real route handlers with Request objects against MemoryStore via makeRig.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import * as signupRoute from "@/app/api/v1/account/signup/route";
import * as approveRoute from "@/app/api/v1/account/devices/approve/route";
import * as deviceStart from "@/app/api/v1/auth/device/start/route";
import * as deviceComplete from "@/app/api/v1/auth/device/complete/route";
import * as claimConfirmRoute from "@/app/api/v1/auth/device/claim-confirm/route";
import * as relayTicketRoute from "@/app/api/v1/account/relay/ticket/route";
import { publicKeyOf, type KeyPair } from "@/lib/crypto";
import { TICKET_BYTES, accountFieldOf, verifyTicket } from "@/lib/relay-connect-ticket";
import { keyPairIds, makeKeypair, makeRig, signedRequest } from "./helpers";

// ---------------------------------------------------------------------------
// Environment plumbing: the route reads RELAY_* per request from
// process.env; every test sets exactly what it needs and afterEach restores
// whatever this process had (the agent-search.test.ts pattern).

const savedEnv: Record<string, string | undefined> = {
  RELAY_TICKET_PRIVATE_KEY: process.env["RELAY_TICKET_PRIVATE_KEY"],
  RELAY_URL: process.env["RELAY_URL"],
  RELAY_TICKET_KEY_ID: process.env["RELAY_TICKET_KEY_ID"],
};

afterEach(() => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

function clearRelayEnv(): void {
  for (const name of Object.keys(savedEnv)) delete process.env[name];
}

/** A fixed route signing seed, the way the hub seed is derived in helpers. */
const ROUTE_SEED = createHash("sha256").update("test-relay-ticket-seed").digest();
const ROUTE_KEY_BASE64 = Buffer.from(ROUTE_SEED).toString("base64");

function setRelayEnv(overrides: Record<string, string | undefined> = {}): void {
  clearRelayEnv();
  process.env["RELAY_TICKET_PRIVATE_KEY"] = ROUTE_KEY_BASE64;
  process.env["RELAY_URL"] = "https://relay.example.com";
  for (const [name, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

// ---------------------------------------------------------------------------
// Rig: signup, machine enrollment, account binding (the heartbeat test's flow)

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

function withCookie(token: string): Record<string, string> {
  return { cookie: `msw_session=${token}` };
}

function sessionTokenOf(res: Response): string {
  const setCookie = res.headers.get("set-cookie") ?? "";
  const match = /msw_session=([0-9a-f]+)/.exec(setCookie);
  expect(match, `set-cookie carried a session token: ${setCookie}`).not.toBeNull();
  return match![1]!;
}

async function createAccount(userName: string): Promise<{ userId: string; token: string }> {
  const res = await signupRoute.POST(
    jsonPost("/api/v1/account/signup", { userName, password: "Correct-Horse-Battery-42!", displayName: "Test User" }, { "x-forwarded-for": nextIp() }),
  );
  if (res.status !== 201) throw new Error(`signup failed: ${res.status} ${await res.text()}`);
  const body = (await res.json()) as { userId: string };
  return { userId: body.userId, token: sessionTokenOf(res) };
}

async function enrollMachine(): Promise<{ keys: KeyPair; installationId: string; userCode: string; deviceCode: string; session: string }> {
  const keys = makeKeypair();
  const { installationId, pubKeyB58 } = keyPairIds(keys);
  const startRes = await deviceStart.POST(
    jsonPost("/api/v1/auth/device/start", { installationId, pubKey: pubKeyB58 }, { "x-forwarded-for": nextIp() }),
  );
  if (startRes.status !== 200) throw new Error(`device/start failed: ${startRes.status} ${await startRes.text()}`);
  const start = (await startRes.json()) as { deviceCode: string; userCode: string };
  await rig.store.approveDevice(start.deviceCode);
  const completeRes = await deviceComplete.POST(
    signedRequest(keys, installationId, "", "/api/v1/auth/device/complete", JSON.stringify({ deviceCode: start.deviceCode }), rig.ctx.now, { ip: nextIp() }),
  );
  if (completeRes.status !== 200) throw new Error(`device/complete failed: ${completeRes.status} ${await completeRes.text()}`);
  const session = (await completeRes.json()) as { token: string };
  return { keys, installationId, userCode: start.userCode, deviceCode: start.deviceCode, session: session.token };
}

interface Enrolled {
  keys: KeyPair;
  installationId: string;
  userCode: string;
  deviceCode: string;
  session: string;
}

async function bind(acctToken: string, m: Enrolled): Promise<void> {
  const claim = await approveRoute.POST(
    jsonPost("/api/v1/account/devices/approve", { userCode: m.userCode }, { ...withCookie(acctToken), "x-forwarded-for": nextIp() }),
  );
  if (claim.status !== 202) throw new Error(`claim failed: ${claim.status} ${await claim.text()}`);
  const confirm = await claimConfirmRoute.POST(
    signedRequest(m.keys, m.installationId, "", "/api/v1/auth/device/claim-confirm", JSON.stringify({ deviceCode: m.deviceCode, accept: true }), rig.ctx.now, { ip: nextIp() }),
  );
  if (confirm.status !== 200) throw new Error(`claim-confirm failed: ${confirm.status} ${await confirm.text()}`);
}

/** One signed ticket request: {} body, the machine's own session. */
async function askTicket(m: Enrolled, body = "{}"): Promise<Response> {
  return relayTicketRoute.POST(
    signedRequest(m.keys, m.installationId, m.session, "/api/v1/account/relay/ticket", body, rig.ctx.now, { ip: nextIp() }),
  );
}

interface TicketReply {
  ticket: string;
  relay: string;
  expiresMs: number;
}

/** A bound machine with a working relay environment — the happy-path rig. */
async function boundMachine(userName: string): Promise<{ acct: { userId: string; token: string }; machine: Enrolled }> {
  const acct = await createAccount(userName);
  const machine = await enrollMachine();
  await bind(acct.token, machine);
  return { acct, machine };
}

// ---------------------------------------------------------------------------

describe("relay connect-ticket route", () => {
  it("unauthenticated (no envelope) -> 401 unsigned_request", async () => {
    setRelayEnv();
    const res = await relayTicketRoute.POST(
      new Request("http://tracker.local/api/v1/account/relay/ticket", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }),
    );
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("unsigned_request");
  });

  it("a valid envelope with a bad x-msp-session -> 401 unauthorized", async () => {
    setRelayEnv();
    const { machine } = await boundMachine("rt-bad-session");
    const res = await relayTicketRoute.POST(
      signedRequest(machine.keys, machine.installationId, "0".repeat(64), "/api/v1/account/relay/ticket", "{}", rig.ctx.now, { ip: nextIp() }),
    );
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("unauthorized");
  });

  it("enrolled but never bound -> 404 unknown_machine (the session alone is not account membership)", async () => {
    setRelayEnv();
    const machine = await enrollMachine();
    const res = await askTicket(machine);
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("unknown_machine");
  });

  it("missing relay environment -> 503 { error: 'relay-not-configured' }, exactly that body", async () => {
    const { machine } = await boundMachine("rt-no-env");
    clearRelayEnv();
    const res = await askTicket(machine);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "relay-not-configured" });
  });

  it("malformed relay environment -> the same 503 (bad key material, non-https relay)", async () => {
    const { machine } = await boundMachine("rt-bad-env");
    for (const env of [
      { RELAY_TICKET_PRIVATE_KEY: "definitely not base64!!" },
      { RELAY_TICKET_PRIVATE_KEY: Buffer.alloc(31).toString("base64") },
      { RELAY_URL: "http://relay.example.com" },
      { RELAY_URL: "https://relay.example.com/path" },
    ]) {
      setRelayEnv(env);
      const res = await askTicket(machine);
      expect(res.status, JSON.stringify(Object.keys(env))).toBe(503);
      expect(await res.json()).toEqual({ error: "relay-not-configured" });
    }
  });

  it("happy path: 200 with a well-formed 144-byte ticket — account = the session's account, publicKey = the machine's own registered key", async () => {
    setRelayEnv();
    const { acct, machine } = await boundMachine("rt-happy");
    const res = await askTicket(machine);
    expect(res.status).toBe(200);
    const body = (await res.json()) as TicketReply;

    expect(body.relay).toBe("https://relay.example.com");
    expect(body.expiresMs).toBe(rig.nowMs + 600_000);

    const frame = Buffer.from(body.ticket, "base64");
    expect(frame.length).toBe(TICKET_BYTES);
    expect(frame.subarray(0, 4).toString("ascii")).toBe("DZT1");
    expect(frame[4]).toBe(1); // keyId default
    expect(frame[5]).toBe(0); // flags
    expect(frame.subarray(6, 8).toString("hex")).toBe("0000"); // reserved
    // The account is the SESSION's account (resolved from the envelope's
    // installation), hashed — and the frame carries the machine's REGISTERED
    // public key, not anything the request said.
    expect(frame.subarray(8, 24).toString("hex")).toBe(Buffer.from(accountFieldOf(acct.userId)).toString("hex"));
    expect(frame.subarray(24, 56).equals(Buffer.from(machine.keys.publicKey))).toBe(true);
    expect(frame.readBigUInt64LE(56)).toBe(BigInt(body.expiresMs));

    // The tracker can verify what it issued, with the public half of the
    // environment seed under the frame's keyId.
    const verdict = verifyTicket(new Uint8Array(frame), publicKeyOf(ROUTE_SEED), rig.nowMs, { expectedKeyId: 1 });
    expect(verdict.ok).toBe(true);
    if (verdict.ok) {
      expect(Buffer.from(verdict.account).toString("hex")).toBe(Buffer.from(accountFieldOf(acct.userId)).toString("hex"));
      expect(verdict.expiresUnixMs).toBe(body.expiresMs);
    }
  });

  it("RELAY_URL is emitted as an origin: a trailing slash never reaches the client", async () => {
    setRelayEnv({ RELAY_URL: "https://relay.example.com/" });
    const { machine } = await boundMachine("rt-origin");
    const res = await askTicket(machine);
    expect(res.status).toBe(200);
    expect(((await res.json()) as TicketReply).relay).toBe("https://relay.example.com");
  });

  it("RELAY_TICKET_KEY_ID selects the frame's keyId byte (default 1)", async () => {
    setRelayEnv({ RELAY_TICKET_KEY_ID: "7" });
    const { machine } = await boundMachine("rt-keyid");
    const res = await askTicket(machine);
    expect(res.status).toBe(200);
    const body = (await res.json()) as TicketReply;
    const frame = Buffer.from(body.ticket, "base64");
    expect(frame[4]).toBe(7);
    expect(verifyTicket(new Uint8Array(frame), publicKeyOf(ROUTE_SEED), rig.nowMs, { expectedKeyId: 7 }).ok).toBe(true);
    expect(verifyTicket(new Uint8Array(frame), publicKeyOf(ROUTE_SEED), rig.nowMs, { expectedKeyId: 1 }).ok).toBe(false);
  });

  it("the body is {} exactly — any other JSON is 400 invalid_body", async () => {
    setRelayEnv();
    const { machine } = await boundMachine("rt-body");
    const res = await askTicket(machine, JSON.stringify({ ticket: "forge" }));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("invalid_body");
  });

  it("a cross-site form post (text/plain) never reaches the JSON parse: 400 invalid_body", async () => {
    setRelayEnv();
    const form = new Request("http://tracker.local/api/v1/account/relay/ticket", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "{}",
    });
    const gated = await relayTicketRoute.POST(form);
    expect(gated.status).toBe(400);
    expect(((await gated.json()) as { error: { code: string } }).error.code).toBe("invalid_body");
  });

  it("a body beyond the frozen 64 KiB cap is 413 payload_too_large", async () => {
    setRelayEnv();
    const { machine } = await boundMachine("rt-cap");
    const res = await askTicket(machine, JSON.stringify({ pad: "x".repeat(70_000) }));
    expect(res.status).toBe(413);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("payload_too_large");
  });

  it("the usual per-installation rate bucket applies: 60 tickets, then 429 rate_limited", async () => {
    setRelayEnv();
    const { machine } = await boundMachine("rt-rate");
    // Enrollment itself (device/complete, claim-confirm) spent two slots of
    // this minute's fixed window — step past the boundary so the loop starts
    // with the full allowance (the limiter keys on floor(now / 60 s)).
    rig.advance(61_000);
    for (let i = 0; i < 60; i++) {
      const res = await askTicket(machine);
      expect(res.status, `ticket ${i + 1}`).toBe(200);
    }
    const exhausted = await askTicket(machine);
    expect(exhausted.status).toBe(429);
    expect(((await exhausted.json()) as { error: { code: string } }).error.code).toBe("rate_limited");
  });
});
