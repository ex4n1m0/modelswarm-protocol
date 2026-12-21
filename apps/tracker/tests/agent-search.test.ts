// DeepClaw agent web-search proxy (POST /account/agent/search): the
// completions route's auth stack under the DEFAULT body cap, the strict
// query schema (no client url / key / count / engine), the fail-closed rule
// that keeps the model key off every host but Z.ai, the SAME durable daily
// allowance as completions (taken BEFORE the paid upstream; a failed call is
// refunded UNLESS the caller is the one who ended it), and the reply mapping
// (five fields per item, plain http(s) links only, well-formed text, and a
// count of what was dropped).
// Same rig as tests/agent-completions.test.ts: real route handlers with
// Request objects against MemoryStore via makeRig; the upstream fetch is
// mocked (vi.spyOn(globalThis, "fetch")). No test ever reaches the network.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as signupRoute from "@/app/api/v1/account/signup/route";
import * as approveRoute from "@/app/api/v1/account/devices/approve/route";
import * as agentCompletionsRoute from "@/app/api/v1/account/agent/completions/route";
import * as searchRoute from "@/app/api/v1/account/agent/search/route";
import * as deviceStart from "@/app/api/v1/auth/device/start/route";
import * as deviceComplete from "@/app/api/v1/auth/device/complete/route";
import * as claimConfirmRoute from "@/app/api/v1/auth/device/claim-confirm/route";
import { retryAfterSeconds } from "@/lib/agent-upstream";
import {
  AGENT_DAILY_LIMIT,
  AGENT_MAX_BODY_BYTES,
  AGENT_SEARCH_DEFAULT_RESULTS,
  AGENT_SEARCH_HOST,
  AGENT_SEARCH_MAX_RESULTS,
  AGENT_SEARCH_TIMEOUT_MS,
  AGENT_SEARCH_URL,
} from "@/lib/constants";
import { MAX_BODY_BYTES } from "@/lib/envelope";
import { ERROR_STATUS } from "@/lib/errors";
import { AgentSearchSchema } from "@/lib/schemas";
import { utcDayKey } from "@/lib/store";
import type { KeyPair } from "@/lib/crypto";
import { BASE_TIME, keyPairIds, makeKeypair, makeRig, signedRequest } from "./helpers";

const SEARCH_PATH = "/api/v1/account/agent/search";
const COMPLETIONS_PATH = "/api/v1/account/agent/completions";
const MIN_BODY = { query: "tall ships" };

/** Production's model upstream since 2026-12-19, with the MODEL_ID a custom
 *  URL requires: the ONE configuration under which search is offered, because
 *  the key sent to the search address is the model key. */
const Z_AI_UPSTREAM = "https://api.z.ai/api/paas/v4/chat/completions";

/** Markers that must never reach a log line (the content-blind test). */
const QUERY_MARKER = "SENTINEL-query-7Qx9-tall-ships";
const KEY_MARKER = "SENTINEL-key-7Qx9-not-a-real-key";
const UPSTREAM_MARKER = "SENTINEL-upstream-body-7Qx9";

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

// ---------------------------------------------------------------------------
// Upstream fixtures

/** A JSON Response, as the mocked upstream answers. */
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** One upstream item in the documented reply shape. `icon` and `refer` are
 *  the real reply's own extras; `ranking` stands for any field this route
 *  has never heard of. None of the three may ever be forwarded. */
function item(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    title: "Title",
    content: "Summary text.",
    link: "https://example.test/page",
    media: "Example Site",
    icon: "https://example.test/favicon.ico",
    publish_date: "2026-05-23",
    refer: "ref_1",
    ranking: 0.75,
    ...overrides,
  };
}

/** The documented 200 reply carrying `items`. */
function searchReply(items: unknown[]): Record<string, unknown> {
  return { id: "search-test", created: 1763683200, search_result: items };
}

/** The forwarded items, as the route returns them. The first four sit inside
 *  the default count of 8; the last three sit beyond it. */
const FORWARDED = [
  { title: "Result 1", url: "https://one.test/a", snippet: "Summary 1.", site: "One", published: "2026-05-23" },
  { title: "Result 2", url: "https://two.test/b", snippet: "Summary 2.", site: "Two", published: "2026-02-02" },
  // http (not only https) is a plain address too.
  { title: "Result 3", url: "http://four.test/d", snippet: "Summary 3.", site: "Four", published: "2026-03-03" },
  { title: "Result 4", url: "https://six.test/g", snippet: "Summary 4.", site: "Six", published: "2026-04-04" },
  { title: "Result 5", url: "https://nine.test/i", snippet: "Summary 5.", site: "Nine", published: "2026-05-05" },
  { title: "Result 6", url: "https://ten.test/j", snippet: "Summary 6.", site: "Ten", published: "2026-06-06" },
  { title: "Result 7", url: "https://eleven.test/k", snippet: "Summary 7.", site: "Eleven", published: "2026-07-07" },
];

const upstreamItemOf = (f: (typeof FORWARDED)[number]) =>
  item({ title: f.title, link: f.url, content: f.snippet, media: f.site, publish_date: f.published });

/** The default reply: eleven items in the documented shape. Within the first
 *  (default) eight sit the links that must be dropped — a javascript: URL, a
 *  user:password@ address, a backslash, and one item with no link at all. */
const DEFAULT_REPLY = searchReply([
  upstreamItemOf(FORWARDED[0]!),
  item({ title: "Dropped: a javascript: link", link: "javascript:alert(1)" }),
  upstreamItemOf(FORWARDED[1]!),
  item({ title: "Dropped: a user:password@ address", link: "https://user:pass@three.test/c" }),
  upstreamItemOf(FORWARDED[2]!),
  item({ title: "Dropped: a backslash in the link", link: "https://five.test/e\\f" }),
  upstreamItemOf(FORWARDED[3]!),
  { title: "Dropped: no link at all", content: "Summary 8.", media: "Eight", refer: "ref_8" },
  upstreamItemOf(FORWARDED[4]!),
  upstreamItemOf(FORWARDED[5]!),
  upstreamItemOf(FORWARDED[6]!),
]);

/** What the mocked completions upstream returns; that route passes it through. */
const COMPLETION = {
  id: "chatcmpl-test",
  object: "chat.completion",
  choices: [{ index: 0, message: { role: "assistant", content: "hello" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
};

type FetchImpl = (url: string, init?: RequestInit) => Promise<Response>;

/** The default upstream: Z.ai's search address answers the documented
 *  shape, anything else (the completions URL) a completion. */
const defaultFetch: FetchImpl = async (url) => jsonResponse(url === AGENT_SEARCH_URL ? DEFAULT_REPLY : COMPLETION);

/** What answers from now on. The ONE spy in beforeEach records every call
 *  and then asks this — so a `fetchCalls` assertion holds whatever answers. */
let upstreamImpl: FetchImpl = defaultFetch;

/** Make the mocked upstream answer with `impl` from now on. */
function mockFetch(impl: FetchImpl): void {
  upstreamImpl = impl;
}

let fetchCalls: Array<{ url: string; init?: RequestInit }>;

beforeEach(() => {
  rig = makeRig({ accountSignupOpen: true });
  ipCounter = 1;
  setEnv("MODEL_API_KEY", "test-model-key");
  setEnv("MODEL_ID", "glm-test");
  setEnv("AGENT_DAILY_LIMIT", undefined);
  setEnv("AGENT_UPSTREAM_URL", Z_AI_UPSTREAM);
  fetchCalls = [];
  upstreamImpl = defaultFetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url: unknown, init?: RequestInit) => {
    fetchCalls.push({ url: String(url), init });
    return upstreamImpl(String(url), init);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  setEnv("MODEL_API_KEY", savedKey);
  setEnv("MODEL_ID", savedModelId);
  setEnv("AGENT_DAILY_LIMIT", savedLimit);
  setEnv("AGENT_UPSTREAM_URL", savedUpstream);
});

// ---------------------------------------------------------------------------
// Rig (as in tests/agent-completions.test.ts)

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

async function searchCall(m: Enrolled, body: unknown, session?: string): Promise<Response> {
  return searchRoute.POST(
    signedRequest(m.keys, m.installationId, session ?? m.session, SEARCH_PATH, JSON.stringify(body), rig.ctx.now),
  );
}

/** signedRequest cannot carry a signal: rebuild its request with one, so a
 *  test can hang up on the route the way a client does. */
async function searchRequestWithSignal(m: Enrolled, body: unknown, signal: AbortSignal): Promise<Request> {
  const signed = signedRequest(m.keys, m.installationId, m.session, SEARCH_PATH, JSON.stringify(body), rig.ctx.now);
  return new Request(signed.url, { method: "POST", headers: signed.headers, body: await signed.text(), signal });
}

/** An upstream that never answers on its own: its fetch ends — as a
 *  rejection, like a real aborted fetch — only when its signal aborts. The
 *  returned promise resolves once the route is inside the call. */
function hangUntilAborted(): Promise<void> {
  let announceCall: () => void = () => {};
  const called = new Promise<void>((resolve) => {
    announceCall = resolve;
  });
  mockFetch((_url, init) => {
    return new Promise<Response>((_resolve, reject) => {
      init!.signal!.addEventListener("abort", () => reject(new DOMException("This operation was aborted", "AbortError")), { once: true });
      announceCall();
    });
  });
  return called;
}

/** An upstream that answers 200 at once with a body that never finishes —
 *  it errors when its signal aborts, like a real response body does. The
 *  returned promise resolves once something READS the body, i.e. once the
 *  route is inside upstream.json(). */
function stallBodyUntilAborted(): Promise<void> {
  let announceRead: () => void = () => {};
  const reading = new Promise<void>((resolve) => {
    announceRead = resolve;
  });
  mockFetch(async (_url, init) => {
    const signal = init!.signal!;
    const body = new ReadableStream<Uint8Array>({
      // One chunk is queued up front, so `pull` runs only once something reads.
      start: (stream) => {
        stream.enqueue(new TextEncoder().encode('{"search_result":['));
        signal.addEventListener("abort", () => stream.error(new DOMException("This operation was aborted", "AbortError")), { once: true });
      },
      pull: () => {
        announceRead();
      },
    });
    return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
  });
  return reading;
}

/** A completion from the same machine: the other drawer on the same pool. */
async function completionCall(m: Enrolled): Promise<Response> {
  return agentCompletionsRoute.POST(
    signedRequest(m.keys, m.installationId, m.session, COMPLETIONS_PATH, JSON.stringify({ messages: [{ role: "user", content: "hello" }] }), rig.ctx.now),
  );
}

interface ErrorShape {
  code: string;
  message: string;
  retryable: boolean;
}

async function errOf(res: Response): Promise<ErrorShape> {
  return ((await res.json()) as { error: ErrorShape }).error;
}

async function resultsOf(res: Response): Promise<Record<string, string>[]> {
  return ((await res.json()) as { results: Record<string, string>[] }).results;
}

/** The JSON body the route forwarded to the upstream (its n-th call). */
function forwardedBody(n = 0): Record<string, unknown> {
  expect(fetchCalls.length).toBeGreaterThan(n);
  return JSON.parse(String(fetchCalls[n]!.init!.body)) as Record<string, unknown>;
}

/** What the account's NEXT take observes: the units already taken today + 1.
 *  (The probe itself takes a unit, so it ends a test — never call it mid-way.) */
async function nextTakeSeesUsed(userId: string): Promise<number> {
  const take = await rig.store.takeAgentAllowance(userId, utcDayKey(rig.nowMs), AGENT_DAILY_LIMIT, rig.nowMs);
  return take.used;
}

/** Spy on the three console sinks — logEvent writes error lines to
 *  console.error and everything else to console.log; console.warn is watched
 *  too, so a direct call would be caught as well (the abuse tests' idiom).
 *  `lines` renders each call to text; `texts` renders each ARGUMENT. */
function captureConsole(): { calls: () => unknown[][]; lines: () => string[]; texts: () => string[] } {
  const calls: unknown[][] = [];
  const record = (...args: unknown[]) => {
    calls.push(args);
  };
  vi.spyOn(console, "log").mockImplementation(record);
  vi.spyOn(console, "error").mockImplementation(record);
  vi.spyOn(console, "warn").mockImplementation(record);
  const render = (arg: unknown) => (typeof arg === "string" ? arg : JSON.stringify(arg));
  return {
    calls: () => calls,
    lines: () => calls.map((call) => call.map(render).join(" ")),
    texts: () => calls.flat().map(render),
  };
}

/** The captured console lines as the objects logEvent wrote. */
function logEvents(calls: unknown[][]): Record<string, unknown>[] {
  return calls.map((call) => JSON.parse(String(call[0])) as Record<string, unknown>);
}

/** The route's upstream_error lines among captured console calls. */
function upstreamErrorEvents(calls: unknown[][]): Record<string, unknown>[] {
  return logEvents(calls).filter((event) => event.code === "upstream_error");
}

// ---------------------------------------------------------------------------

/** The fail-closed answer: 503 search_not_configured, not retryable, and no
 *  call was made — the key never left the server. */
async function expectNotConfigured(res: Response): Promise<void> {
  expect(res.status).toBe(503);
  expect(await errOf(res)).toMatchObject({ code: "search_not_configured", retryable: false });
  expect(fetchCalls).toHaveLength(0);
}

/** The console lines hold exactly ONE error-level line — the fail-closed
 *  one, naming the path and a reason. */
function expectOneRefusalLine(calls: unknown[][]): void {
  const events = calls.map((call) => JSON.parse(String(call[0])) as { level: string; code: string; path?: string; reason?: string });
  const errors = events.filter((event) => event.level === "error");
  expect(errors).toHaveLength(1);
  expect(errors[0]).toMatchObject({ code: "search_not_configured", path: SEARCH_PATH });
  expect(typeof errors[0]!.reason).toBe("string");
  expect(events.filter((event) => event.code === "search_not_configured")).toHaveLength(1);
}

describe("agent search: auth + schema gates", () => {
  it("unsigned request -> 401 unsigned_request", async () => {
    const res = await searchRoute.POST(
      new Request(`http://tracker.local${SEARCH_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(MIN_BODY),
      }),
    );
    expect(res.status).toBe(401);
    expect(await errOf(res)).toMatchObject({ code: "unsigned_request" });
    expect(fetchCalls).toHaveLength(0);
  });

  it("bad session -> 401 unauthorized", async () => {
    const { m } = await boundMachine("search-bad-session");
    const res = await searchCall(m, MIN_BODY, "not-a-real-session");
    expect(res.status).toBe(401);
    expect(await errOf(res)).toMatchObject({ code: "unauthorized" });
    expect(fetchCalls).toHaveLength(0);
  });

  it("a signed request with NO session -> 401 unauthorized (the session is required here, not optional)", async () => {
    const { m } = await boundMachine("search-no-session");
    // A valid envelope over a valid body — everything but the x-msp-session.
    const res = await searchCall(m, MIN_BODY, "");
    expect(res.status).toBe(401);
    expect(await errOf(res)).toMatchObject({ code: "unauthorized" });
    expect(fetchCalls).toHaveLength(0);
  });

  it("non-JSON content-type -> 400 invalid_body (the gate is first)", async () => {
    const res = await searchRoute.POST(
      new Request(`http://tracker.local${SEARCH_PATH}`, {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: JSON.stringify(MIN_BODY),
      }),
    );
    expect(res.status).toBe(400);
    // The content-type gate's own answer.
    expect(await errOf(res)).toEqual({ code: "invalid_body", message: "content-type must be application/json", retryable: false });
    expect(fetchCalls).toHaveLength(0);
  });

  it("enrolled but unbound -> 404 unknown_machine; revoked -> 404 too", async () => {
    const acct = await createAccount("search-unbound");
    const m = await enrollMachine();
    const unbound = await searchCall(m, MIN_BODY);
    expect(unbound.status).toBe(404);
    expect(await errOf(unbound)).toMatchObject({ code: "unknown_machine" });

    await bind(acct.token, m);
    expect((await searchCall(m, MIN_BODY)).status).toBe(200);
    await rig.store.revokeAccountMachine(acct.userId, m.installationId);
    const revoked = await searchCall(m, MIN_BODY);
    expect(revoked.status).toBe(404);
    expect(await errOf(revoked)).toMatchObject({ code: "unknown_machine" });
    // Only the bound machine's one search reached the upstream.
    expect(fetchCalls).toHaveLength(1);
  });

  it("client-supplied model / url / key / count / search_engine fields are rejected (strict)", async () => {
    const { m } = await boundMachine("search-strict");
    const extras = [
      { model: "glm-5.3-flash" },
      { url: "https://evil.example/" },
      { key: "x" },
      { api_key: "x" },
      { count: 50 },
      { search_engine: "search-std" },
      { search_query: "x" },
      { provider: "zai" },
    ];
    for (const extra of extras) {
      const res = await searchCall(m, { ...MIN_BODY, ...extra });
      expect(res.status, JSON.stringify(extra)).toBe(400);
      expect(await errOf(res), JSON.stringify(extra)).toMatchObject({ code: "invalid_body" });
    }
    expect(fetchCalls).toHaveLength(0);
  });

  it("a missing, empty, whitespace-only, non-string or over-long query is rejected", async () => {
    const { m } = await boundMachine("search-query-bounds");
    const bodies: unknown[] = [
      {},
      { query: "" },
      { query: "   " },
      { query: "\t\n" },
      { query: "\u00a0" }, // a non-breaking space is whitespace to trim() too
      { query: 42 },
      { query: null },
      { query: "x".repeat(501) },
    ];
    for (const body of bodies) {
      const res = await searchCall(m, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(await errOf(res), JSON.stringify(body)).toMatchObject({ code: "invalid_body" });
    }
    expect(fetchCalls).toHaveLength(0);
  });

  it("max_results must be an integer in 1..AGENT_SEARCH_MAX_RESULTS", async () => {
    const { m } = await boundMachine("search-max-results-bounds");
    const values = [0, -1, AGENT_SEARCH_MAX_RESULTS + 1, 1.5, 1e3, "5", null, {}];
    for (const max_results of values) {
      const res = await searchCall(m, { ...MIN_BODY, max_results });
      expect(res.status, String(max_results)).toBe(400);
      expect(await errOf(res), String(max_results)).toMatchObject({ code: "invalid_body" });
    }
    expect(fetchCalls).toHaveLength(0);
  });

  it("the bounds are inclusive (a 500-char query, max_results = the max), and the query is trimmed first", async () => {
    const { m } = await boundMachine("search-bounds-inclusive");
    const fiveHundred = "q".repeat(500);
    const ok = await searchCall(m, { query: fiveHundred, max_results: AGENT_SEARCH_MAX_RESULTS });
    expect(ok.status).toBe(200);
    expect(forwardedBody()).toEqual({ search_engine: "search-prime", search_query: fiveHundred, count: AGENT_SEARCH_MAX_RESULTS });

    // 504 characters as sent, 500 once trimmed: accepted, forwarded trimmed.
    const padded = await searchCall(m, { query: `  ${fiveHundred}  ` });
    expect(padded.status).toBe(200);
    expect(forwardedBody(1).search_query).toBe(fiveHundred);
  });

  it("AgentSearchSchema is exported from lib/schemas, trims, and is strict", () => {
    expect(AgentSearchSchema.parse({ query: "  tall ships  " })).toEqual({ query: "tall ships" });
    expect(AgentSearchSchema.safeParse({ query: "tall ships", count: 5 }).success).toBe(false);
  });
});

describe("agent search: body cap", () => {
  it("a body over 64 KiB but under the 4 MiB agent cap -> 413 payload_too_large: the DEFAULT cap applies", async () => {
    const { m } = await boundMachine("search-too-big");
    const body = JSON.stringify({ ...MIN_BODY, pad: "x".repeat(70_000) });
    const bytes = Buffer.byteLength(body);
    expect(bytes).toBeGreaterThan(MAX_BODY_BYTES);
    expect(bytes).toBeLessThan(AGENT_MAX_BODY_BYTES); // the raised cap would have let it through
    const res = await searchRoute.POST(
      signedRequest(m.keys, m.installationId, m.session, SEARCH_PATH, body, rig.ctx.now),
    );
    expect(res.status).toBe(413);
    // The default cap keeps the frozen "request body exceeds 64 KiB" wording
    // (only a raised cap names its own byte ceiling).
    expect(await errOf(res)).toMatchObject({ code: "payload_too_large", message: "request body exceeds 64 KiB" });
    expect(fetchCalls).toHaveLength(0);
  });

  it("a body under the cap is read and reaches the schema", async () => {
    const { m } = await boundMachine("search-under-cap");
    // ~60 KiB: under the cap, so it is parsed — and the strict schema refuses the padding.
    const res = await searchCall(m, { ...MIN_BODY, pad: "x".repeat(60_000) });
    expect(res.status).toBe(400);
    expect(await errOf(res)).toMatchObject({ code: "invalid_body" });
    expect(fetchCalls).toHaveLength(0);
  });

  it("an oversized body is refused UNREAD: the default 64 KiB cap sits on the FIRST gate", async () => {
    let read = false;
    const encode = (text: string) => new TextEncoder().encode(text);
    const stream = new ReadableStream<Uint8Array>({
      // One chunk is queued up front, so `pull` runs only once something READS the stream.
      start: (controller) => controller.enqueue(encode("x".repeat(1024))),
      pull: (controller) => {
        read = true;
        controller.enqueue(encode("x".repeat(70 * 1024)));
        controller.close();
      },
    });
    // The envelope gate would give the same 413 at its own default cap — but
    // only AFTER this route read the body. The declared size alone must refuse it.
    // (A stream body needs duplex "half", a key lib.dom's RequestInit does not declare.)
    const init: RequestInit & { duplex: "half" } = {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": String(71 * 1024) },
      body: stream,
      duplex: "half",
    };
    const res = await searchRoute.POST(new Request(`http://tracker.local${SEARCH_PATH}`, init));
    expect(res.status).toBe(413);
    expect(await errOf(res)).toMatchObject({ code: "payload_too_large", message: "request body exceeds 64 KiB" });
    expect(read).toBe(false);
  });

  it("MAX_BODY_BYTES is still the frozen 64 KiB", () => {
    expect(MAX_BODY_BYTES).toBe(64 * 1024);
  });
});

describe("agent search: configuration — fail closed, the key never travels", () => {
  it.each([
    ["unset", undefined],
    ["empty", ""],
    ["blank", "   "],
  ])(
    "MODEL_API_KEY %s -> 503 search_not_configured before any allowance; no call; one error line",
    async (_label, key) => {
      const { acct, m } = await boundMachine("search-no-key");
      setEnv("MODEL_API_KEY", key);
      const console_ = captureConsole();
      const res = await searchCall(m, MIN_BODY);
      await expectNotConfigured(res);
      expectOneRefusalLine(console_.calls());
      // The refused search took no unit: the first real take is used=1.
      expect(await nextTakeSeesUsed(acct.userId)).toBe(1);
    },
  );

  it.each([
    ["the default upstream (Venice AI)", undefined],
    ["another host", "https://api.example.test/v1/chat/completions"],
    ["a host that merely starts with api.z.ai", "https://api.z.ai.evil.test/v1/chat/completions"],
    ["api.z.ai inside the path of another host", "https://evil.test/api.z.ai/v4/chat/completions"],
    ["api.z.ai over plain http (ignored — the default is used)", "http://api.z.ai/api/paas/v4/chat/completions"],
    ["api.z.ai on another port", "https://api.z.ai:8443/api/paas/v4/chat/completions"],
  ])(
    "model upstream = %s -> 503 search_not_configured; fetch is NEVER called, so the key never travels; no allowance burned; one error line",
    async (_label, upstream) => {
      const { acct, m } = await boundMachine("search-not-z-ai");
      setEnv("AGENT_UPSTREAM_URL", upstream);
      const console_ = captureConsole();
      const res = await searchCall(m, MIN_BODY);
      await expectNotConfigured(res);
      expectOneRefusalLine(console_.calls());
      expect(await nextTakeSeesUsed(acct.userId)).toBe(1);
    },
  );

  it("model upstream on api.z.ai -> search IS offered: the paid call goes to the Z.ai search address", async () => {
    const { m } = await boundMachine("search-z-ai");
    expect(process.env.AGENT_UPSTREAM_URL).toBe(Z_AI_UPSTREAM);
    expect((await searchCall(m, MIN_BODY)).status).toBe(200);
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]!.url).toBe(AGENT_SEARCH_URL);
    // The frozen address and origin, spelled out.
    expect(AGENT_SEARCH_URL).toBe("https://api.z.ai/api/paas/v4/web_search");
    expect(AGENT_SEARCH_HOST).toBe("https://api.z.ai");
  });

  it("the model upstream's origin is read from env, per request", async () => {
    const { m } = await boundMachine("search-origin-per-request");
    // Refused while the model upstream is elsewhere...
    setEnv("AGENT_UPSTREAM_URL", "https://api.example.test/v1/chat/completions");
    expect((await searchCall(m, MIN_BODY)).status).toBe(503);
    // ...offered the moment it points at Z.ai, with no restart.
    setEnv("AGENT_UPSTREAM_URL", Z_AI_UPSTREAM);
    expect((await searchCall(m, MIN_BODY)).status).toBe(200);
    expect(fetchCalls).toHaveLength(1);
  });

  it("search_not_configured is a 503 in the frozen status map", () => {
    expect(ERROR_STATUS.search_not_configured).toBe(503);
  });

  it("a Node, force-dynamic route bounded at 30 s (the upstream fetch at 25 s)", () => {
    expect(searchRoute.runtime).toBe("nodejs");
    expect(searchRoute.dynamic).toBe("force-dynamic");
    expect(searchRoute.maxDuration).toBe(30);
    expect(AGENT_SEARCH_TIMEOUT_MS).toBe(25_000);
  });
});

describe("agent search: spend bound, one pool with completions", () => {
  it("a search takes exactly one unit of the account's day", async () => {
    const { acct, m } = await boundMachine("search-one-unit");
    expect((await searchCall(m, MIN_BODY)).status).toBe(200);
    expect(await nextTakeSeesUsed(acct.userId)).toBe(2);
  });

  it("exhausted -> 429 rate_limited + retry-after (seconds to the next UTC midnight); upstream called only `limit` times", async () => {
    const { m } = await boundMachine("search-capped");
    setEnv("AGENT_DAILY_LIMIT", "3");
    for (let i = 0; i < 3; i++) expect((await searchCall(m, MIN_BODY)).status).toBe(200);
    const refused = await searchCall(m, MIN_BODY);
    expect(refused.status).toBe(429);
    // The same answer the completions route gives.
    expect(await errOf(refused)).toEqual({
      code: "rate_limited",
      message: "daily agent allowance exhausted; retry after UTC midnight",
      retryable: true,
    });
    const retryAfter = Number(refused.headers.get("retry-after"));
    expect(Number.isFinite(retryAfter) && retryAfter > 0).toBe(true);
    // BASE_TIME is noon UTC: ~12 h remain in the day.
    expect(retryAfter).toBeGreaterThan(11 * 3600);
    expect(retryAfter).toBeLessThanOrEqual(12 * 3600);
    expect(fetchCalls).toHaveLength(3);
  });

  it("the pool is ONE: with AGENT_DAILY_LIMIT=1 a search succeeds, a second search is 429, and a completion of the same account is 429 too", async () => {
    const { m } = await boundMachine("search-shared-pool");
    setEnv("AGENT_DAILY_LIMIT", "1");
    expect((await searchCall(m, MIN_BODY)).status).toBe(200);
    const again = await searchCall(m, MIN_BODY);
    expect(again.status).toBe(429);
    expect(await errOf(again)).toMatchObject({ code: "rate_limited" });
    const completion = await completionCall(m);
    expect(completion.status).toBe(429);
    expect(await errOf(completion)).toMatchObject({ code: "rate_limited" });
    // Only the search reached an upstream.
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]!.url).toBe(AGENT_SEARCH_URL);
  });

  it("...and the other way round: a completion spends the unit a search would have taken", async () => {
    const { m } = await boundMachine("search-shared-pool-reverse");
    setEnv("AGENT_DAILY_LIMIT", "1");
    expect((await completionCall(m)).status).toBe(200);
    const refused = await searchCall(m, MIN_BODY);
    expect(refused.status).toBe(429);
    expect(await errOf(refused)).toMatchObject({ code: "rate_limited" });
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]!.url).not.toBe(AGENT_SEARCH_URL);
  });

  it("the allowance resets at the next UTC day (dayKey from the injected clock)", async () => {
    const { m } = await boundMachine("search-rollover");
    setEnv("AGENT_DAILY_LIMIT", "1");
    expect((await searchCall(m, MIN_BODY)).status).toBe(200);
    expect((await searchCall(m, MIN_BODY)).status).toBe(429);
    // BASE_TIME is 12:00 UTC; +12 h +1 s crosses midnight but stays inside the
    // 24 h device session (no heartbeat needed to keep it alive).
    rig.advance(12 * 60 * 60 * 1000 + 1000);
    expect((await searchCall(m, MIN_BODY)).status).toBe(200);
  });

  it("retryAfterSeconds: whole seconds to the next UTC midnight, never below 1", () => {
    const day = "2026-11-04";
    const midnight = Date.UTC(2026, 10, 4); // the day's 00:00:00.000Z
    expect(retryAfterSeconds(day, midnight)).toBe(24 * 3600);
    // One millisecond in: still a whole 24 h (it rounds up, never down).
    expect(retryAfterSeconds(day, midnight + 1)).toBe(24 * 3600);
    expect(retryAfterSeconds(day, BASE_TIME)).toBe(12 * 3600);
    // Half a second before the next midnight is ONE second, not zero.
    expect(retryAfterSeconds(day, midnight + 24 * 3600 * 1000 - 500)).toBe(1);
    // A caller the clock has already carried past the day waits a second, not "now".
    expect(retryAfterSeconds(day, midnight + 48 * 3600 * 1000)).toBe(1);
  });
});

describe("agent search: the upstream call and the reply mapping", () => {
  it("valid signed request -> 200 results; the server names the engine, the count and the key", async () => {
    const { m } = await boundMachine("search-happy");
    const res = await searchCall(m, { query: "  tall ships  " });
    expect(res.status).toBe(200);
    // Within the default count of 8: the four plain links, in the upstream's
    // order, each reduced to five fields — and four of those eight items had
    // an unusable link, which the reply says with a count.
    expect(await res.json()).toEqual({ results: FORWARDED.slice(0, 4), dropped: 4 });

    // The paid call: the documented request, and nothing of the client's but the query.
    expect(fetchCalls).toHaveLength(1);
    const call = fetchCalls[0]!;
    expect(call.url).toBe(AGENT_SEARCH_URL);
    expect(call.init!.method).toBe("POST");
    const headers = call.init!.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer test-model-key");
    expect(headers["Content-Type"]).toBe("application/json");
    // No other header rides along.
    expect(Object.keys(headers).sort()).toEqual(["Authorization", "Content-Type"]);
    expect(JSON.parse(String(call.init!.body))).toEqual({
      search_engine: "search-prime",
      search_query: "tall ships",
      count: 8,
    });
    expect(AGENT_SEARCH_DEFAULT_RESULTS).toBe(8);
    // A redirect can never carry the key to another host.
    expect(call.init!.redirect).toBe("error");
    // Aborts on client disconnect OR the deadline.
    expect(call.init!.signal).toBeInstanceOf(AbortSignal);
  });

  it("max_results names the count sent upstream AND how many items may come back", async () => {
    const { m } = await boundMachine("search-max-results");
    const res = await searchCall(m, { query: "tall ships", max_results: 3 });
    expect(res.status).toBe(200);
    expect(forwardedBody().count).toBe(3);
    // The first three upstream items — the second is the javascript: one.
    expect(await resultsOf(res)).toEqual(FORWARDED.slice(0, 2));
  });

  it("more items than the count asks for are dropped, the upstream's order kept", async () => {
    const { m } = await boundMachine("search-order");
    // The default reply has eleven items; the default count is 8, so the last
    // three never make it (the happy-path test pins that). Asking for all:
    const res = await searchCall(m, { query: "tall ships", max_results: 20 });
    expect(forwardedBody().count).toBe(20);
    expect(await resultsOf(res)).toEqual(FORWARDED);
  });

  it("only the five mapped fields are forwarded — icon, refer and unknown upstream fields are not", async () => {
    const { m } = await boundMachine("search-five-fields");
    const results = await resultsOf(await searchCall(m, MIN_BODY));
    expect(results.length).toBeGreaterThan(0);
    for (const result of results) {
      expect(Object.keys(result).sort()).toEqual(["published", "site", "snippet", "title", "url"]);
    }
  });

  it("an item whose link is not a plain http(s) address is dropped, never forwarded", async () => {
    const { m } = await boundMachine("search-unsafe-links");
    const unsafe: Array<[string, unknown]> = [
      ["a javascript: URL", "javascript:alert(1)"],
      ["a mixed-case javascript: URL", "JaVaScRiPt:alert(1)"],
      ["a javascript: URL behind a space", " javascript:alert(1)"],
      ["a data: URL", "data:text/html,<script>alert(1)</script>"],
      ["a file: URL", "file:///C:/Windows/System32/calc.exe"],
      ["ftp", "ftp://host.test/x"],
      ["protocol-relative", "//evil.test/x"],
      ["relative", "/search?q=x"],
      ["not a URL", "not a url"],
      ["user:password@", "https://user:pass@host.test/"],
      ["a user name only", "https://user@host.test/"],
      ["a backslash before the host", "https://good.test\\@evil.test/"],
      ["a backslash in the path", "https://good.test/\\@evil.test/"],
      ["a tab inside the host", "https://a.te\tst.com/x"],
      ["a tab in the path", "https://host.test/a\tb"],
      ["a newline in the link", "https://host.test/a\nb"],
      ["a space in the path", "https://host.test/a b"],
      ["spaces around the link", "  https://host.test/x  "],
      ["a NUL in the path", "https://host.test/a\0b"],
      ["a non-breaking space", "https://host.test/a\u00a0b"],
      ["a zero-width space", "https://host.test/a\u200bb"],
      ["a bidi override", "https://host.test/a\u202eb"],
      ["a soft hyphen", "https://host.test/a\u00adb"],
      ["a lone surrogate (half of an emoji pair)", "https://host.test/a\uD83Db"],
      ["over 2000 characters", `https://host.test/${"a".repeat(2000)}`],
      ["a number, not a string", 42],
      ["null", null],
      ["an empty string", ""],
    ];
    const kept = { title: "Kept", url: "https://kept.test/", snippet: "Summary text.", site: "Example Site", published: "2026-05-23" };
    for (const [label, link] of unsafe) {
      mockFetch(async () => jsonResponse(searchReply([item({ link }), item({ title: "Kept", link: "https://kept.test/" })])));
      const res = await searchCall(m, MIN_BODY);
      expect(res.status, label).toBe(200);
      // The unsafe one is gone; its neighbour is untouched.
      expect(await resultsOf(res), label).toEqual([kept]);
    }
  });

  it("an ordinary address is forwarded exactly as the upstream gave it — encoded, in its own script, with a port, 2000 characters long", async () => {
    const { m } = await boundMachine("search-ordinary-links");
    const twoThousand = `https://host.test/${"a".repeat(1982)}`;
    expect(twoThousand.length).toBe(2000); // the bound itself: accepted, not one more
    const links = [
      "https://host.test/a%20b?q=x%2By&z=1#frag",
      "https://例え.テスト/例",
      "HTTPS://HOST.TEST/X",
      "http://host.test:8080/p",
      twoThousand,
    ];
    for (const link of links) {
      mockFetch(async () => jsonResponse(searchReply([item({ link })])));
      expect(await resultsOf(await searchCall(m, MIN_BODY)), link.slice(0, 60)).toEqual([
        { title: "Title", url: link, snippet: "Summary text.", site: "Example Site", published: "2026-05-23" },
      ]);
    }
  });

  it("an item with no link, or one that is not an object at all, is dropped", async () => {
    const { m } = await boundMachine("search-malformed-items");
    mockFetch(async () =>
      jsonResponse(searchReply([{ title: "No link" }, null, "a string", 42, [], item({ title: "Kept", link: "https://kept.test/" })])),
    );
    expect(await resultsOf(await searchCall(m, MIN_BODY))).toEqual([
      { title: "Kept", url: "https://kept.test/", snippet: "Summary text.", site: "Example Site", published: "2026-05-23" },
    ]);
  });

  it("absent fields become \"\" — and so do ones that are not strings (nothing is stringified)", async () => {
    const { m } = await boundMachine("search-absent-fields");
    mockFetch(async () =>
      jsonResponse(searchReply([{ link: "https://bare.test/" }, item({ title: 42, content: null, media: ["a"], publish_date: { y: 2026 } })])),
    );
    expect(await resultsOf(await searchCall(m, MIN_BODY))).toEqual([
      { title: "", url: "https://bare.test/", snippet: "", site: "", published: "" },
      { title: "", url: "https://example.test/page", snippet: "", site: "", published: "" },
    ]);
  });

  it("control characters (C0, DEL, C1) become spaces; then the field is trimmed", async () => {
    const { m } = await boundMachine("search-control-chars");
    mockFetch(async () =>
      jsonResponse(
        searchReply([
          item({
            title: "\u0000A\u0001title\u001F\twith\nlines\r\u007Fand\u0080C1\u009F",
            // U+009F is no whitespace to trim(): only replace-THEN-trim yields "Summary."
            content: "  \u0085Summary.\u009F  ",
            media: "\u000B\u000C Site",
            publish_date: "2026-05-23\u0000",
          }),
        ]),
      ),
    );
    expect(await resultsOf(await searchCall(m, MIN_BODY))).toEqual([
      {
        // Runs are not collapsed — each control character is one space.
        title: "A title  with lines  and C1",
        url: "https://example.test/page",
        snippet: "Summary.",
        site: "Site",
        published: "2026-05-23",
      },
    ]);
  });

  it.each([
    ["title", "title", 300],
    ["snippet", "content", 1500],
    ["site", "media", 120],
    ["published", "publish_date", 40],
  ])("%s is cut to %i code points; exactly %i is kept whole", async (field, upstreamField, max) => {
    const { m } = await boundMachine("search-cut");
    mockFetch(async () => jsonResponse(searchReply([item({ [upstreamField]: "x".repeat(max + 1) })])));
    const over = await resultsOf(await searchCall(m, MIN_BODY));
    expect(over[0]![field]!).toBe("x".repeat(max));

    mockFetch(async () => jsonResponse(searchReply([item({ [upstreamField]: "y".repeat(max) })])));
    const atBound = await resultsOf(await searchCall(m, MIN_BODY));
    expect(atBound[0]![field]!).toBe("y".repeat(max));
  });

  it("the cut lands on a code-point boundary — never through a surrogate pair", async () => {
    const { m } = await boundMachine("search-surrogate");
    const emoji = "\u{1F600}"; // two UTF-16 units, one code point
    const cases: Array<[string, string]> = [
      // 299 + 1 = 300 code points: whole.
      ["a".repeat(299) + emoji, "a".repeat(299) + emoji],
      // 301 code points: cut to 300 KEEPS the emoji whole. A UTF-16 slice(0, 300)
      // would have returned its first half.
      ["a".repeat(299) + emoji + "b", "a".repeat(299) + emoji],
      // The emoji is the 301st code point: dropped, not halved.
      ["a".repeat(300) + emoji, "a".repeat(300)],
      [emoji.repeat(301), emoji.repeat(300)],
    ];
    for (const [sent, expected] of cases) {
      mockFetch(async () => jsonResponse(searchReply([item({ title: sent })])));
      const title = (await resultsOf(await searchCall(m, MIN_BODY)))[0]!.title;
      expect(title).toBe(expected);
      expect(Array.from(title)).toHaveLength(300);
      expect(title.isWellFormed()).toBe(true);
    }
  });

  it("an empty search_result -> 200 { results: [], dropped: 0 }; the unit stays spent (the call was answered)", async () => {
    const { acct, m } = await boundMachine("search-empty");
    mockFetch(async () => jsonResponse(searchReply([])));
    const res = await searchCall(m, MIN_BODY);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ results: [], dropped: 0 });
    expect(await nextTakeSeesUsed(acct.userId)).toBe(2);
  });

  it("when every item is dropped -> 200 { results: [], dropped: n } (and no refund: the upstream answered, and billed, the call)", async () => {
    const { acct, m } = await boundMachine("search-all-dropped");
    mockFetch(async () => jsonResponse(searchReply([item({ link: "javascript:alert(1)" }), { title: "no link" }])));
    const res = await searchCall(m, MIN_BODY);
    expect(res.status).toBe(200);
    // The app must not read this as "nothing found": Z.ai DID return two.
    const body = (await res.json()) as { results: unknown[]; dropped: unknown };
    expect(body).toEqual({ results: [], dropped: 2 });
    // A count — nothing of the dropped items travels.
    expect(typeof body.dropped).toBe("number");
    expect(Object.keys(body).sort()).toEqual(["dropped", "results"]);
    expect(await nextTakeSeesUsed(acct.userId)).toBe(2);
  });

  it("`dropped` counts the items not forwarded among the first `count` — and nothing beyond it", async () => {
    const { m } = await boundMachine("search-dropped");
    // Four of the default reply's first eight items have an unusable link.
    expect(await (await searchCall(m, MIN_BODY)).json()).toEqual({ results: FORWARDED.slice(0, 4), dropped: 4 });
    // Three asked for: one of the first three is unusable.
    const three = await searchCall(m, { ...MIN_BODY, max_results: 3 });
    expect(await three.json()).toEqual({ results: FORWARDED.slice(0, 2), dropped: 1 });
    // All asked for: still four — the three items beyond the default count are
    // usable, so asking for them adds results, not drops.
    const all = await searchCall(m, { ...MIN_BODY, max_results: 20 });
    expect(await all.json()).toEqual({ results: FORWARDED, dropped: 4 });
  });

  it("a clean reply says dropped: 0", async () => {
    const { m } = await boundMachine("search-dropped-zero");
    mockFetch(async () => jsonResponse(searchReply([upstreamItemOf(FORWARDED[0]!), upstreamItemOf(FORWARDED[1]!)])));
    expect(await (await searchCall(m, MIN_BODY)).json()).toEqual({ results: FORWARDED.slice(0, 2), dropped: 0 });
  });

  it.each([
    ["title", "title"],
    ["snippet", "content"],
    ["site", "media"],
    ["published", "publish_date"],
  ])(
    "%s cut inside an emoji pair is forwarded repaired (U+FFFD), a whole pair untouched — and the reply holds no lone surrogate",
    async (field, upstreamField) => {
      const { m } = await boundMachine("search-well-formed");
      const emoji = "\u{1F600}";
      const cases: Array<[string, string]> = [
        // A lone HIGH surrogate: the first half of a pair the upstream cut.
        ["Ships of the line \uD83D", "Ships of the line \uFFFD"],
        // A lone LOW surrogate: the second half.
        ["\uDE00abc", "\uFFFDabc"],
        ["\uD83D\uD83D", "\uFFFD\uFFFD"],
        // A reversed pair.
        ["\uDE00\uD83D", "\uFFFD\uFFFD"],
        // A lone one just before a whole pair: only the lone one is repaired.
        ["\uD83D" + emoji, "\uFFFD" + emoji],
        // A proper pair is untouched.
        ["a" + emoji + "b", "a" + emoji + "b"],
      ];
      for (const [sent, expected] of cases) {
        // The oracle: the standard's own answer for this string.
        expect(expected, JSON.stringify(sent)).toBe(sent.toWellFormed());
        // (The mock's JSON.stringify turns the lone surrogate into a \udXXX
        // escape, exactly as it reaches the route from the real upstream.)
        mockFetch(async () => jsonResponse(searchReply([item({ [upstreamField]: sent })])));
        const res = await searchCall(m, MIN_BODY);
        const text = await res.text();
        // JSON.stringify writes an unpaired surrogate as a \udXXX escape — and
        // the app's strict parser refuses the whole reply over one. There is none.
        expect(/\\ud[89ab][0-9a-f]{2}/i.test(text), JSON.stringify(sent)).toBe(false);
        expect(text.isWellFormed()).toBe(true);
        const result = ((JSON.parse(text) as { results: Record<string, string>[] }).results)[0]!;
        expect(result[field]!, JSON.stringify(sent)).toBe(expected);
      }
    },
  );
});

describe("agent search: who ended the call decides the unit", () => {
  // A failed paid call is refunded UNLESS the caller is the one who ended it:
  // the upstream may already have billed the owner for a search nobody waited
  // for, and a refund would let a client search for free — sign, let the
  // server call, hang up, repeat — outside the day's cap. The server's own
  // deadline counts as the server's end; without that clause a slow upstream
  // (where the app gives up just before the server does) would drain the
  // day's allowance call by call.

  it("a client that hangs up mid-call keeps its unit: 502, then 429 under a limit of 1; the call is bounded at AGENT_SEARCH_TIMEOUT_MS", async () => {
    const { m } = await boundMachine("search-hangup");
    setEnv("AGENT_DAILY_LIMIT", "1");
    const controller = new AbortController();
    const req = await searchRequestWithSignal(m, MIN_BODY, controller.signal);
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
    const console_ = captureConsole();
    const called = hangUntilAborted();

    const pending = searchRoute.POST(req);
    await called; // the route is inside fetch
    controller.abort(); // the client goes away
    const res = await pending;
    expect(res.status).toBe(502);
    expect(await errOf(res)).toMatchObject({ code: "upstream_error", retryable: true });
    // The unit STAYS spent: under the limit of 1 the next search is refused.
    const again = await searchCall(m, MIN_BODY);
    expect(again.status).toBe(429);
    expect(await errOf(again)).toMatchObject({ code: "rate_limited" });
    // The log says who aborted: the client — and not the deadline.
    expect(upstreamErrorEvents(console_.calls())).toMatchObject([{ reason: "fetch_failed", clientAborted: true, deadline: false }]);
    expect(timeoutSpy).toHaveBeenCalledWith(AGENT_SEARCH_TIMEOUT_MS);
  });

  it("the server's own deadline ends a call -> the unit goes back", async () => {
    const { m } = await boundMachine("search-deadline");
    setEnv("AGENT_DAILY_LIMIT", "1");
    const controller = new AbortController();
    const req = await searchRequestWithSignal(m, MIN_BODY, controller.signal);
    // The server's deadline, under the test's control: it fires when told to.
    const deadline = new AbortController();
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => deadline.signal);
    const console_ = captureConsole();
    const called = hangUntilAborted();

    const pending = searchRoute.POST(req);
    await called;
    // How a slow call really ends: the app's own request timeout fires a
    // little before the server's, so the caller closes first...
    controller.abort();
    // ...and then the server's deadline does.
    deadline.abort();
    const res = await pending;
    expect(res.status).toBe(502);
    expect(await errOf(res)).toMatchObject({ code: "upstream_error", retryable: true });
    expect(timeoutSpy).toHaveBeenCalledWith(AGENT_SEARCH_TIMEOUT_MS);
    // The unit came back: the deadline was reached, so this was no mere hang-up
    // — under the limit of 1 the retry still passes.
    upstreamImpl = defaultFetch;
    expect((await searchCall(m, MIN_BODY)).status).toBe(200);
    expect(upstreamErrorEvents(console_.calls())).toMatchObject([{ reason: "fetch_failed", clientAborted: true, deadline: true }]);
  });

  it("...and it does when the caller is still waiting at the deadline", async () => {
    const { m } = await boundMachine("search-deadline-caller-waiting");
    setEnv("AGENT_DAILY_LIMIT", "1");
    const deadline = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => deadline.signal);
    const console_ = captureConsole();
    const called = hangUntilAborted();

    const pending = searchCall(m, MIN_BODY); // no client signal: the caller is still waiting
    await called;
    deadline.abort(); // 25 s pass, and the SERVER gives up
    const res = await pending;
    expect(res.status).toBe(502);
    upstreamImpl = defaultFetch;
    expect((await searchCall(m, MIN_BODY)).status).toBe(200);
    expect(upstreamErrorEvents(console_.calls())).toMatchObject([{ reason: "fetch_failed", clientAborted: false, deadline: true }]);
  });

  it("a client that hangs up while the BODY is being read keeps its unit too", async () => {
    const { m } = await boundMachine("search-hangup-in-body");
    setEnv("AGENT_DAILY_LIMIT", "1");
    const controller = new AbortController();
    const req = await searchRequestWithSignal(m, MIN_BODY, controller.signal);
    const console_ = captureConsole();
    const reading = stallBodyUntilAborted();

    const pending = searchRoute.POST(req);
    await reading; // the route is inside upstream.json()
    controller.abort(); // the client goes away mid-body
    const res = await pending;
    expect(res.status).toBe(502);
    expect(await errOf(res)).toMatchObject({ code: "upstream_error", retryable: true });
    const again = await searchCall(m, MIN_BODY);
    expect(again.status).toBe(429);
    expect(upstreamErrorEvents(console_.calls())).toMatchObject([{ reason: "caller_hung_up" }]);
  });

  it("the server's deadline ends a body read -> the unit goes back, logged as the deadline", async () => {
    const { m } = await boundMachine("search-deadline-in-body");
    setEnv("AGENT_DAILY_LIMIT", "1");
    const controller = new AbortController();
    const req = await searchRequestWithSignal(m, MIN_BODY, controller.signal);
    const deadline = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => deadline.signal);
    const console_ = captureConsole();
    const reading = stallBodyUntilAborted();

    const pending = searchRoute.POST(req);
    await reading; // the route is inside upstream.json()
    // The caller closes first, then the deadline fires — and of the two, the
    // log names the deadline.
    controller.abort();
    deadline.abort();
    const res = await pending;
    expect(res.status).toBe(502);
    upstreamImpl = defaultFetch;
    expect((await searchCall(m, MIN_BODY)).status).toBe(200);
    expect(upstreamErrorEvents(console_.calls())).toMatchObject([{ reason: "deadline" }]);
  });

  it.each([
    ["a non-OK status", (): Response => new Response("boom", { status: 500 }), "search upstream returned 500"],
    ["a 200 with no search_result", (): Response => jsonResponse({ error: { code: "1113" } }), "search upstream returned no search result"],
  ])("%s refunds as before, whoever hung up", async (_label, answer, message) => {
    const { m } = await boundMachine("search-refund-as-before");
    setEnv("AGENT_DAILY_LIMIT", "1");
    const controller = new AbortController();
    const req = await searchRequestWithSignal(m, MIN_BODY, controller.signal);
    // An upstream that ignores the abort and answers anyway.
    let announceCall: () => void = () => {};
    const called = new Promise<void>((resolve) => {
      announceCall = resolve;
    });
    mockFetch((_url, init) => {
      return new Promise<Response>((resolve) => {
        init!.signal!.addEventListener("abort", () => resolve(answer()), { once: true });
        announceCall();
      });
    });

    const pending = searchRoute.POST(req);
    await called;
    controller.abort();
    const res = await pending;
    expect(res.status).toBe(502);
    expect(await errOf(res)).toMatchObject({ code: "upstream_error", message });
    // The unit came back, as it always did on these two.
    upstreamImpl = defaultFetch;
    expect((await searchCall(m, MIN_BODY)).status).toBe(200);
  });
});

describe("agent search: an upstream failure refunds the unit", () => {
  /** Run one failing upstream through the route under AGENT_DAILY_LIMIT=1: a
   *  502 upstream_error, then — because the unit came back — a retry that
   *  succeeds. Without the refund that retry would be 429. */
  async function failsAndRefunds(name: string, failing: FetchImpl): Promise<void> {
    const { m } = await boundMachine(name);
    setEnv("AGENT_DAILY_LIMIT", "1");
    mockFetch(failing);
    const res = await searchCall(m, MIN_BODY);
    expect(res.status).toBe(502);
    expect(await errOf(res)).toMatchObject({ code: "upstream_error", retryable: true });
    expect(fetchCalls).toHaveLength(1); // it was a paid attempt, not a refusal
    upstreamImpl = defaultFetch;
    expect((await searchCall(m, MIN_BODY)).status).toBe(200);
  }

  it("upstream fetch failure -> 502 upstream_error", async () => {
    await failsAndRefunds("search-fetch-fail", async () => {
      throw new Error("network down");
    });
  });

  it.each([401, 403, 429, 500, 503])(
    "upstream non-OK (%i) -> 502 upstream_error; the status alone is logged, the error body is never read",
    async (status) => {
      const { acct, m } = await boundMachine("search-non-ok");
      mockFetch(async () => jsonResponse({ error: { code: "1113", message: UPSTREAM_MARKER } }, status));
      const console_ = captureConsole();
      // Nothing of the upstream's body is read on a non-OK status.
      const jsonSpy = vi.spyOn(Response.prototype, "json");
      const textSpy = vi.spyOn(Response.prototype, "text");
      const bodySpy = vi.spyOn(Response.prototype, "body", "get");

      const res = await searchCall(m, MIN_BODY);
      expect(res.status).toBe(502);
      expect(jsonSpy).not.toHaveBeenCalled();
      expect(textSpy).not.toHaveBeenCalled();
      expect(bodySpy).not.toHaveBeenCalled();

      // The client is told the status (it is no secret)...
      expect(await errOf(res)).toEqual({
        code: "upstream_error",
        message: `search upstream returned ${status}`,
        retryable: true,
      });
      // ...and so is the log — the status alone, never the upstream's error body.
      const lines = console_.lines();
      expect(lines.some((line) => line.includes(`"status":${status}`))).toBe(true);
      expect(lines.some((line) => line.includes(UPSTREAM_MARKER))).toBe(false);
      // The failed call gave its unit back.
      expect(await nextTakeSeesUsed(acct.userId)).toBe(1);
    },
  );

  it("upstream 200 with a non-JSON body -> 502 upstream_error", async () => {
    await failsAndRefunds("search-not-json", async () => new Response("<html>not json</html>", { status: 200, headers: { "content-type": "text/html" } }));
  });

  it("upstream 200 with an empty body -> 502 upstream_error", async () => {
    await failsAndRefunds("search-empty-body", async () => new Response("", { status: 200 }));
  });

  it.each([
    ["an error object", { error: { code: "1113", message: "no balance" } }],
    ["null", null],
    ["a bare string", "ok"],
    ["a top-level array", []],
    ["a search_result that is not an array", { search_result: "none" }],
    ["results under another name", { results: [] }],
  ])("upstream 200 whose JSON has no search_result array (%s) -> 502 upstream_error", async (_label, reply) => {
    await failsAndRefunds("search-no-search-result", async () => jsonResponse(reply));
  });

  it("each failure kind is 502 on its own, with the upstream status it was given — and logs what it was", async () => {
    const { m } = await boundMachine("search-failure-shapes");
    // [label, upstream, the client's message, what is logged]
    const shapes: Array<[string, FetchImpl, string, Record<string, unknown>]> = [
      ["fetch throws", async () => { throw new Error("network down"); }, "search upstream request failed", { reason: "fetch_failed", clientAborted: false, deadline: false }],
      ["non-OK", async () => jsonResponse({ error: {} }, 502), "search upstream returned 502", { status: 502 }],
      ["not JSON", async () => new Response("nope", { status: 200 }), "search upstream returned a non-JSON body", { reason: "not_json" }],
      ["no search_result", async () => jsonResponse({ error: {} }), "search upstream returned no search result", { reason: "no_search_result" }],
    ];
    for (const [label, impl, message, logged] of shapes) {
      mockFetch(impl);
      const console_ = captureConsole();
      const res = await searchCall(m, MIN_BODY);
      expect(res.status, label).toBe(502);
      expect(await errOf(res), label).toEqual({ code: "upstream_error", message, retryable: true });
      // One line, saying which failure it was — and nothing else.
      const events = upstreamErrorEvents(console_.calls());
      expect(events, label).toHaveLength(1);
      expect(events[0], label).toMatchObject(logged);
    }
  });
});

describe("agent search: nothing of the content is logged", () => {
  it("the query, the key and both bodies appear in no console line — across a success, upstream failures and refused requests", async () => {
    // Watching from before the account exists, so the enrollment flow is covered too.
    const console_ = captureConsole();
    setEnv("MODEL_API_KEY", KEY_MARKER);
    const { m } = await boundMachine("search-content-blind");

    // A success: the query goes upstream, the upstream's text comes back.
    mockFetch(async () =>
      jsonResponse(searchReply([item({ title: UPSTREAM_MARKER, content: `${UPSTREAM_MARKER} summary`, link: `https://one.test/?q=${UPSTREAM_MARKER}` })])),
    );
    expect((await searchCall(m, { query: QUERY_MARKER, max_results: 5 })).status).toBe(200);

    // Upstream failures: a non-OK status whose error body carries the marker...
    mockFetch(async () => jsonResponse({ error: { code: "1113", message: `${UPSTREAM_MARKER} for ${QUERY_MARKER}` } }, 500));
    expect((await searchCall(m, { query: QUERY_MARKER })).status).toBe(502);
    // ...a fetch error whose message carries it (and the key)...
    mockFetch(async () => {
      throw new Error(`boom ${QUERY_MARKER} ${KEY_MARKER}`);
    });
    expect((await searchCall(m, { query: QUERY_MARKER })).status).toBe(502);
    // ...and a 200 with no search_result.
    mockFetch(async () => jsonResponse({ error: { message: UPSTREAM_MARKER } }));
    expect((await searchCall(m, { query: QUERY_MARKER })).status).toBe(502);

    // Refused requests: the schema, the spend cap, the configuration.
    expect((await searchCall(m, { query: QUERY_MARKER, url: "https://evil.example/" })).status).toBe(400);
    setEnv("AGENT_DAILY_LIMIT", "1"); // the one successful search spent it
    expect((await searchCall(m, { query: QUERY_MARKER })).status).toBe(429);
    setEnv("AGENT_DAILY_LIMIT", undefined);
    setEnv("MODEL_API_KEY", undefined);
    expect((await searchCall(m, { query: QUERY_MARKER })).status).toBe(503);
    setEnv("MODEL_API_KEY", KEY_MARKER);
    setEnv("AGENT_UPSTREAM_URL", undefined);
    expect((await searchCall(m, { query: QUERY_MARKER })).status).toBe(503);

    const lines = console_.lines();
    // The spies saw the routes log (so "absent" below is not vacuous).
    expect(lines.some((line) => line.includes('"code":"upstream_error"'))).toBe(true);
    expect(lines.some((line) => line.includes('"code":"search_not_configured"'))).toBe(true);
    expect(lines.some((line) => line.includes('"code":"invalid_body"'))).toBe(true);
    expect(lines.length).toBeGreaterThan(3);
    // Every logged argument, one by one.
    const texts = console_.texts();
    expect(texts.length).toBeGreaterThan(3);
    for (const text of texts) {
      expect(text.includes(QUERY_MARKER)).toBe(false);
      expect(text.includes(KEY_MARKER)).toBe(false);
      expect(text.includes(UPSTREAM_MARKER)).toBe(false);
      expect(text.includes("Bearer")).toBe(false);
    }
  });
});
