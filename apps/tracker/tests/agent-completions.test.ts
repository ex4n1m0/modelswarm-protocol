// DeepClaw agent completions proxy (POST /account/agent/completions): the
// signed-machine auth stack with a RAISED body cap (4 MiB), the strict
// conversation schema (no client model/key/url), the durable per-account
// daily spend cap taken BEFORE the paid upstream, and the upstream
// passthrough (the default, or env AGENT_UPSTREAM_URL + MODEL_ID).
// Same rig as tests/account-heartbeat.test.ts: real route handlers with
// Request objects against MemoryStore via makeRig; the upstream fetch is
// mocked (vi.spyOn(globalThis, "fetch"), as in tests/hub.test.ts).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as signupRoute from "@/app/api/v1/account/signup/route";
import * as approveRoute from "@/app/api/v1/account/devices/approve/route";
import * as agentRoute from "@/app/api/v1/account/agent/completions/route";
import * as deviceStart from "@/app/api/v1/auth/device/start/route";
import * as deviceComplete from "@/app/api/v1/auth/device/complete/route";
import * as claimConfirmRoute from "@/app/api/v1/auth/device/claim-confirm/route";
import {
  AGENT_DAILY_LIMIT,
  AGENT_MAX_BODY_BYTES,
  AGENT_MAX_TOOLS,
  AGENT_MODEL_ID,
  AGENT_UPSTREAM_TIMEOUT_MS,
  AGENT_UPSTREAM_URL,
} from "@/lib/constants";
import { MAX_BODY_BYTES } from "@/lib/envelope";
import { utcDayKey } from "@/lib/store";
import type { KeyPair } from "@/lib/crypto";
import { keyPairIds, makeKeypair, makeRig, signedRequest } from "./helpers";

let rig: ReturnType<typeof makeRig>;
let ipCounter = 1;

const savedKey = process.env.MODEL_API_KEY;
const savedModelId = process.env.MODEL_ID;
const savedLimit = process.env.AGENT_DAILY_LIMIT;
const savedUpstream = process.env.AGENT_UPSTREAM_URL;
// process.env's well-known keys are typed read-only; tests mutate anyway.
const setEnv = (key: string, value: string | undefined) => {
  const env = process.env as Record<string, string | undefined>;
  if (value === undefined) delete env[key];
  else env[key] = value;
};

/** The completion the mocked upstream returns; the route passes it through. */
const COMPLETION = {
  id: "chatcmpl-test",
  object: "chat.completion",
  choices: [{ index: 0, message: { role: "assistant", content: "hello" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
};

let fetchCalls: Array<{ url: string; init?: RequestInit }>;

beforeEach(() => {
  rig = makeRig({ accountSignupOpen: true });
  ipCounter = 1;
  setEnv("MODEL_API_KEY", "test-model-key");
  setEnv("MODEL_ID", undefined);
  setEnv("AGENT_DAILY_LIMIT", undefined);
  setEnv("AGENT_UPSTREAM_URL", undefined);
  fetchCalls = [];
  // Default upstream: a valid completion. No test ever reaches the network.
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url: unknown, init?: RequestInit) => {
    fetchCalls.push({ url: String(url), init });
    return new Response(JSON.stringify(COMPLETION), { status: 200, headers: { "content-type": "application/json" } });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  setEnv("MODEL_API_KEY", savedKey);
  setEnv("MODEL_ID", savedModelId);
  setEnv("AGENT_DAILY_LIMIT", savedLimit);
  setEnv("AGENT_UPSTREAM_URL", savedUpstream);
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

interface Enrolled {
  keys: KeyPair;
  installationId: string;
  userCode: string;
  deviceCode: string;
  session: string;
}

async function enrollMachine(): Promise<Enrolled> {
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

/** A bound machine + its account, ready to call the proxy. */
async function boundMachine(name: string): Promise<{ acct: { userId: string; token: string }; m: Enrolled }> {
  const acct = await createAccount(name);
  const m = await enrollMachine();
  await bind(acct.token, m);
  return { acct, m };
}

const MIN_BODY = { messages: [{ role: "user", content: "hello" }] };

async function agentCall(m: Enrolled, body: unknown, session?: string): Promise<Response> {
  return agentRoute.POST(
    signedRequest(m.keys, m.installationId, session ?? m.session, "/api/v1/account/agent/completions", JSON.stringify(body), rig.ctx.now),
  );
}

async function errCode(res: Response): Promise<string> {
  return ((await res.json()) as { error: { code: string } }).error.code;
}

/** The JSON body the route forwarded to the upstream. */
function forwardedBody(): Record<string, unknown> {
  expect(fetchCalls.length).toBeGreaterThan(0);
  return JSON.parse(String(fetchCalls[0]!.init!.body)) as Record<string, unknown>;
}

// ---------------------------------------------------------------------------

describe("agent completions: auth + schema gates", () => {
  it("unsigned request -> 401 unsigned_request", async () => {
    const res = await agentRoute.POST(
      new Request("http://tracker.local/api/v1/account/agent/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(MIN_BODY),
      }),
    );
    expect(res.status).toBe(401);
    expect(await errCode(res)).toBe("unsigned_request");
    expect(fetchCalls).toHaveLength(0);
  });

  it("bad session -> 401 unauthorized", async () => {
    const { m } = await boundMachine("agent-bad-session");
    const res = await agentCall(m, MIN_BODY, "not-a-real-session");
    expect(res.status).toBe(401);
    expect(await errCode(res)).toBe("unauthorized");
    expect(fetchCalls).toHaveLength(0);
  });

  it("non-JSON content-type -> 400 invalid_body (gate is first)", async () => {
    const res = await agentRoute.POST(
      new Request("http://tracker.local/api/v1/account/agent/completions", {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: JSON.stringify(MIN_BODY),
      }),
    );
    expect(res.status).toBe(400);
    expect(await errCode(res)).toBe("invalid_body");
  });

  it("client-supplied model / key / url / stream fields are rejected (strict)", async () => {
    const { m } = await boundMachine("agent-strict");
    for (const extra of [{ model: "gpt-4" }, { api_key: "x" }, { url: "https://evil.example" }, { provider: "openai" }, { stream: true }, { temperature: 0.5 }]) {
      const res = await agentCall(m, { ...MIN_BODY, ...extra });
      expect(res.status).toBe(400);
      expect(await errCode(res)).toBe("invalid_body");
    }
    expect(fetchCalls).toHaveLength(0);
  });

  it("empty/missing messages and out-of-range max_tokens are rejected", async () => {
    const { m } = await boundMachine("agent-bounds");
    for (const body of [{ messages: [] }, {}, { messages: [{ role: "user" }], max_tokens: 0 }, { ...MIN_BODY, max_tokens: 8193 }, { ...MIN_BODY, max_tokens: 1.5 }]) {
      const res = await agentCall(m, body);
      expect(res.status).toBe(400);
      expect(await errCode(res)).toBe("invalid_body");
    }
    expect(fetchCalls).toHaveLength(0);
  });

  it("a tool list of AGENT_MAX_TOOLS is accepted; one more -> 400 invalid_body, upstream never called", async () => {
    const { m } = await boundMachine("agent-tools-cap");
    const toolAt = (i: number) => ({ type: "function", function: { name: `tool_${i}`, description: "x", parameters: { type: "object", properties: {} } } });
    const full = Array.from({ length: AGENT_MAX_TOOLS }, (_, i) => toolAt(i));
    // Deeparzak 0.16.1 (69 tools) was refused under the old bound of 64.
    expect(full.length).toBeGreaterThan(69);
    const ok = await agentCall(m, { ...MIN_BODY, tools: full });
    expect(ok.status).toBe(200);
    expect(forwardedBody().tools).toEqual(full);
    const over = await agentCall(m, { ...MIN_BODY, tools: [...full, toolAt(AGENT_MAX_TOOLS)] });
    expect(over.status).toBe(400);
    expect(await errCode(over)).toBe("invalid_body");
    expect(fetchCalls).toHaveLength(1);
  });

  it("enrolled but unbound -> 404 unknown_machine; revoked -> 404 too", async () => {
    const acct = await createAccount("agent-unbound");
    const m = await enrollMachine();
    const unbound = await agentCall(m, MIN_BODY);
    expect(unbound.status).toBe(404);
    expect(await errCode(unbound)).toBe("unknown_machine");

    await bind(acct.token, m);
    expect((await agentCall(m, MIN_BODY)).status).toBe(200);
    await rig.store.revokeAccountMachine(acct.userId, m.installationId);
    const revoked = await agentCall(m, MIN_BODY);
    expect(revoked.status).toBe(404);
    expect(await errCode(revoked)).toBe("unknown_machine");
  });
});

describe("agent completions: body cap", () => {
  it("a body between 64 KiB and 4 MiB is accepted (the raised cap)", async () => {
    const { m } = await boundMachine("agent-big-ok");
    const content = "x".repeat(200_000); // ~200 KiB, over the frozen peer cap
    expect(Buffer.byteLength(content)).toBeGreaterThan(MAX_BODY_BYTES);
    const res = await agentCall(m, { messages: [{ role: "user", content }] });
    expect(res.status).toBe(200);
    expect(forwardedBody().messages).toEqual([{ role: "user", content }]);
  });

  it("a body over 4 MiB -> 413 payload_too_large, upstream never called", async () => {
    const { m } = await boundMachine("agent-too-big");
    const content = "x".repeat(AGENT_MAX_BODY_BYTES + 1024);
    const res = await agentCall(m, { messages: [{ role: "user", content }] });
    expect(res.status).toBe(413);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("payload_too_large");
    // The raised cap names its own byte ceiling (the default-cap routes keep
    // the frozen "request body exceeds 64 KiB" wording — pinned in abuse.test).
    expect(body.error.message).toBe(`request body exceeds ${AGENT_MAX_BODY_BYTES} bytes`);
    expect(fetchCalls).toHaveLength(0);
  });

  it("the frozen 64 KiB peer cap is unchanged (MAX_BODY_BYTES still 64 KiB)", () => {
    expect(MAX_BODY_BYTES).toBe(64 * 1024);
    expect(AGENT_MAX_BODY_BYTES).toBe(4 * 1024 * 1024);
    expect(AGENT_MAX_BODY_BYTES).toBeGreaterThan(MAX_BODY_BYTES);
  });
});

describe("agent completions: configuration + spend cap", () => {
  it("missing MODEL_API_KEY -> 503 model_not_configured, no allowance burned", async () => {
    const { acct, m } = await boundMachine("agent-no-key");
    setEnv("MODEL_API_KEY", undefined);
    const res = await agentCall(m, MIN_BODY);
    expect(res.status).toBe(503);
    expect(await errCode(res)).toBe("model_not_configured");
    expect(fetchCalls).toHaveLength(0);
    // The misconfigured call took no unit: the first real take is used=1.
    const take = await rig.store.takeAgentAllowance(acct.userId, utcDayKey(rig.nowMs), AGENT_DAILY_LIMIT, rig.nowMs);
    expect(take).toEqual({ ok: true, used: 1 });
  });

  it("spend cap exceeded -> 429 rate_limited + Retry-After; upstream called only `limit` times", async () => {
    const { m } = await boundMachine("agent-capped");
    setEnv("AGENT_DAILY_LIMIT", "2");
    expect((await agentCall(m, MIN_BODY)).status).toBe(200);
    expect((await agentCall(m, MIN_BODY)).status).toBe(200);
    const refused = await agentCall(m, MIN_BODY);
    expect(refused.status).toBe(429);
    const body = (await refused.json()) as { error: { code: string; retryable: boolean } };
    expect(body.error.code).toBe("rate_limited");
    expect(body.error.retryable).toBe(true);
    const retryAfter = Number(refused.headers.get("retry-after"));
    expect(Number.isFinite(retryAfter) && retryAfter > 0).toBe(true);
    // BASE_TIME is noon UTC: ~12 h remain in the day.
    expect(retryAfter).toBeGreaterThan(11 * 3600);
    expect(retryAfter).toBeLessThanOrEqual(12 * 3600);
    expect(fetchCalls).toHaveLength(2);
  });

  it("the allowance resets at the next UTC day (dayKey from the injected clock)", async () => {
    const { m } = await boundMachine("agent-rollover");
    setEnv("AGENT_DAILY_LIMIT", "1");
    expect((await agentCall(m, MIN_BODY)).status).toBe(200);
    expect((await agentCall(m, MIN_BODY)).status).toBe(429);
    // BASE_TIME is 12:00 UTC; +12 h +1 s crosses midnight but stays inside the
    // 24 h device session (no heartbeat needed to keep it alive).
    rig.advance(12 * 60 * 60 * 1000 + 1000);
    expect((await agentCall(m, MIN_BODY)).status).toBe(200);
  });
});

describe("agent completions: upstream passthrough", () => {
  it("valid signed request -> 200 passthrough; server injects model+key; allowance incremented", async () => {
    const { acct, m } = await boundMachine("agent-happy");
    const tools = [{ type: "function", function: { name: "get_weather", description: "Look up weather", parameters: { type: "object", properties: { city: { type: "string" } } } } }];
    const messages = [
      { role: "system", content: "You are helpful." },
      { role: "user", content: [{ type: "text", text: "what is in this image?" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] },
      // Unknown OpenAI keys pass through verbatim (tool_calls / tool_call_id).
      { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: "{\"city\":\"Oslo\"}" } }] },
      { role: "tool", tool_call_id: "call_1", content: "sunny" },
    ];
    const res = await agentCall(m, { messages, tools, max_tokens: 256 });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(COMPLETION);

    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]!.url).toBe(AGENT_UPSTREAM_URL);
    const headers = fetchCalls[0]!.init!.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer test-model-key");
    expect(headers["Content-Type"]).toBe("application/json");
    const sent = forwardedBody();
    expect(sent.model).toBe(AGENT_MODEL_ID);
    expect(sent.stream).toBe(false);
    expect(sent.messages).toEqual(messages);
    expect(sent.tools).toEqual(tools);
    expect(sent.max_tokens).toBe(256);
    // Nothing else is forwarded — no client model/key/url, no extra knobs.
    expect(Object.keys(sent).sort()).toEqual(["max_tokens", "messages", "model", "stream", "tools"]);

    // The route took one unit; the next take observes used=2.
    const take = await rig.store.takeAgentAllowance(acct.userId, utcDayKey(rig.nowMs), AGENT_DAILY_LIMIT, rig.nowMs);
    expect(take).toEqual({ ok: true, used: 2 });
  });

  it("MODEL_ID env override is forwarded; absent tools/max_tokens are omitted", async () => {
    const { m } = await boundMachine("agent-model-id");
    setEnv("MODEL_ID", "custom-model");
    const res = await agentCall(m, MIN_BODY);
    expect(res.status).toBe(200);
    const sent = forwardedBody();
    expect(sent.model).toBe("custom-model");
    expect(Object.keys(sent).sort()).toEqual(["messages", "model", "stream"]);
  });

  it("AGENT_UPSTREAM_URL (https) + MODEL_ID -> the paid call goes to that URL", async () => {
    const { m } = await boundMachine("agent-upstream-env");
    setEnv("AGENT_UPSTREAM_URL", "https://api.example.test/v1/chat/completions");
    setEnv("MODEL_ID", "glm-test");
    expect((await agentCall(m, MIN_BODY)).status).toBe(200);
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]!.url).toBe("https://api.example.test/v1/chat/completions");
    expect(forwardedBody().model).toBe("glm-test");
  });

  it("a custom upstream without MODEL_ID -> 503 model_not_configured, no call, no allowance burned", async () => {
    const { acct, m } = await boundMachine("agent-upstream-no-model");
    setEnv("AGENT_UPSTREAM_URL", "https://api.example.test/v1/chat/completions");
    const res = await agentCall(m, MIN_BODY);
    expect(res.status).toBe(503);
    expect(await errCode(res)).toBe("model_not_configured");
    expect(fetchCalls).toHaveLength(0);
    const take = await rig.store.takeAgentAllowance(acct.userId, utcDayKey(rig.nowMs), AGENT_DAILY_LIMIT, rig.nowMs);
    expect(take).toEqual({ ok: true, used: 1 });
  });

  it.each(["http://api.example.test/v1/chat/completions", "not a url", " "])(
    "AGENT_UPSTREAM_URL %j is ignored — the default upstream is used",
    async (bad) => {
      const { m } = await boundMachine("agent-upstream-bad");
      setEnv("AGENT_UPSTREAM_URL", bad);
      expect((await agentCall(m, MIN_BODY)).status).toBe(200);
      expect(fetchCalls).toHaveLength(1);
      // The key never follows a non-https or unparsable value.
      expect(fetchCalls[0]!.url).toBe(AGENT_UPSTREAM_URL);
      expect(forwardedBody().model).toBe(AGENT_MODEL_ID);
    },
  );

  it("upstream non-OK -> 502 upstream_error (status logged, body never read)", async () => {
    const { m } = await boundMachine("agent-502");
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("upstream boom", { status: 500 }));
    const res = await agentCall(m, MIN_BODY);
    expect(res.status).toBe(502);
    const body = (await res.json()) as { error: { code: string; retryable: boolean } };
    expect(body.error.code).toBe("upstream_error");
    expect(body.error.retryable).toBe(true);
  });

  it("upstream fetch failure -> 502 upstream_error", async () => {
    const { m } = await boundMachine("agent-fetch-fail");
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      throw new Error("network down");
    });
    const res = await agentCall(m, MIN_BODY);
    expect(res.status).toBe(502);
    expect(await errCode(res)).toBe("upstream_error");
  });

  it("upstream 200 with a non-JSON body -> 502 upstream_error", async () => {
    const { m } = await boundMachine("agent-not-json");
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("<html>not json</html>", { status: 200, headers: { "content-type": "text/html" } }));
    const res = await agentCall(m, MIN_BODY);
    expect(res.status).toBe(502);
    expect(await errCode(res)).toBe("upstream_error");
  });

  it("an upstream failure refunds the allowance — an outage cannot drain the day's quota", async () => {
    const { m } = await boundMachine("agent-refund");
    setEnv("AGENT_DAILY_LIMIT", "1");
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("boom", { status: 500 }));
    expect((await agentCall(m, MIN_BODY)).status).toBe(502);
    // Venice recovers: with limit=1 the retry still passes because the failed
    // call gave its unit back (without the refund this retry would be 429).
    fetchSpy.mockImplementation(async () => new Response(JSON.stringify(COMPLETION), { status: 200, headers: { "content-type": "application/json" } }));
    expect((await agentCall(m, MIN_BODY)).status).toBe(200);
  });

  it("a refund never pushes the counter negative (floor at 0)", async () => {
    const { acct } = await boundMachine("agent-refund-floor");
    const day = utcDayKey(rig.nowMs);
    await rig.store.refundAgentAllowance(acct.userId, day); // no row yet — no-op
    const take = await rig.store.takeAgentAllowance(acct.userId, day, AGENT_DAILY_LIMIT, rig.nowMs);
    expect(take).toEqual({ ok: true, used: 1 });
  });
});

describe("agent completions: who ended the call decides the unit", () => {
  // A failed paid call is refunded UNLESS the caller is the one who ended it
  // (the search route's rule, pinned in tests/agent-search.test.ts): the
  // upstream may already have billed the owner for a completion nobody waited
  // for, and a refund would let a client get model calls for free — sign, let
  // the server call, hang up, repeat — outside the day's cap. The server's
  // own deadline counts as the server's end.

  /** signedRequest cannot carry a signal: rebuild its request with one, so a
   *  test can hang up on the route the way a client does. */
  async function agentRequestWithSignal(m: Enrolled, body: unknown, signal: AbortSignal): Promise<Request> {
    const signed = signedRequest(m.keys, m.installationId, m.session, "/api/v1/account/agent/completions", JSON.stringify(body), rig.ctx.now);
    return new Request(signed.url, { method: "POST", headers: signed.headers, body: await signed.text(), signal });
  }

  /** An upstream that never answers on its own: it ends — as a fetch
   *  rejection — only when its signal aborts. Resolves once the route is
   *  inside the call. */
  function hangUntilAborted(): Promise<void> {
    let announceCall: () => void = () => {};
    const called = new Promise<void>((resolve) => {
      announceCall = resolve;
    });
    vi.spyOn(globalThis, "fetch").mockImplementation((_url: unknown, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init!.signal!.addEventListener("abort", () => reject(new DOMException("This operation was aborted", "AbortError")), { once: true });
        announceCall();
      });
    });
    return called;
  }

  it("a client that hangs up mid-call keeps its unit: 502, then 429 under a limit of 1", async () => {
    const { m } = await boundMachine("agent-hangup");
    setEnv("AGENT_DAILY_LIMIT", "1");
    const controller = new AbortController();
    const req = await agentRequestWithSignal(m, MIN_BODY, controller.signal);
    const called = hangUntilAborted();

    const pending = agentRoute.POST(req);
    await called; // the route is inside fetch
    controller.abort(); // the client goes away
    const res = await pending;
    expect(res.status).toBe(502);
    expect(await errCode(res)).toBe("upstream_error");
    // The unit STAYS spent: under the limit of 1 the next completion is refused.
    const again = await agentCall(m, MIN_BODY);
    expect(again.status).toBe(429);
    expect(await errCode(again)).toBe("rate_limited");
  });

  it("the server's own deadline ends a call -> the unit goes back", async () => {
    const { m } = await boundMachine("agent-deadline");
    setEnv("AGENT_DAILY_LIMIT", "1");
    const controller = new AbortController();
    const req = await agentRequestWithSignal(m, MIN_BODY, controller.signal);
    // The server's deadline, under the test's control: it fires when told to.
    const deadline = new AbortController();
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => deadline.signal);
    const called = hangUntilAborted();

    const pending = agentRoute.POST(req);
    await called;
    // How a slow call really ends: the app's own request timeout (55 s, like
    // the server's) fires a little before the server's, so the caller closes
    // first...
    controller.abort();
    // ...and then the server's deadline does.
    deadline.abort();
    const res = await pending;
    expect(res.status).toBe(502);
    expect(await errCode(res)).toBe("upstream_error");
    expect(timeoutSpy).toHaveBeenCalledWith(AGENT_UPSTREAM_TIMEOUT_MS);
    // The unit came back: the deadline was reached, so this was no mere
    // hang-up — with limit=1 the retry still passes (it would be 429 otherwise).
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify(COMPLETION), { status: 200, headers: { "content-type": "application/json" } }));
    expect((await agentCall(m, MIN_BODY)).status).toBe(200);
  });
});