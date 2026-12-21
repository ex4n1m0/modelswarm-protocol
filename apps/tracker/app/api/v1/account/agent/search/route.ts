// POST /api/v1/account/agent/search — the DeepClaw agent's web-search proxy.
//
// The public Windows app's agent has a web_search tool, and every search
// asks this route. The search is Z.ai's standalone Web Search API, called
// with the SAME key as the model upstream (MODEL_API_KEY): the key never
// reaches the client, and the deployment needs no second key and no new env
// variable.
//
// Auth is exactly the completions route's stack (MSP1 signed envelope + the
// x-msp-session from auth/device/complete), under the default 64 KiB body
// cap: a search body is one short query. The signing machine must be
// ACTIVE-bound to an account; unbound/revoked answer the same 404
// unknown_machine (no existence oracle).
//
// Fail closed BEFORE any allowance is taken (503 search_not_configured). The
// key sent to the search address is the model key, so it is a Z.ai key only
// while the model upstream is Z.ai: search is offered only when that
// upstream's origin is exactly AGENT_SEARCH_HOST. On the default (Venice AI)
// or any other origin fetch is never called — another provider's key must
// never travel to Z.ai, or anywhere but its own upstream.
//
// Spend comes from the SAME durable allowance as completions: one unit is
// one paid upstream call (a search bills $0.01 on the owner's Z.ai balance),
// taken BEFORE the paid call. WHO ENDED a failed call then decides the unit:
// a call the CALLER abandoned (it hung up) keeps it — the upstream may have
// billed the owner for an answer nobody waited for — while one that failed on
// its own (fetch error / non-OK / non-JSON / no search_result, the server's
// own deadline included) gets it back, so an upstream outage cannot drain
// the day's allowance.
//
// Only the validated query and the result count go upstream. On the way
// back, an item is reduced to title / link / content / media / publish_date
// — icon, refer and every other upstream field are not forwarded — and one
// whose link is not a plain http(s) address is dropped, not passed on; the
// reply is { results, dropped }, the count letting the app tell "nothing
// found" from "found, but nothing usable". Text is forwarded well-formed and
// without control characters. The query, the key and both bodies stay out
// of every log line (F3): only codes and statuses are logged.

import { agentDailyLimit, agentUpstreamUrl, retryAfterSeconds } from "@/lib/agent-upstream";
import {
  AGENT_SEARCH_DEFAULT_RESULTS,
  AGENT_SEARCH_HOST,
  AGENT_SEARCH_TIMEOUT_MS,
  AGENT_SEARCH_URL,
} from "@/lib/constants";
import { getTrackerContext } from "@/lib/context";
import { parseJsonBody, readBody, verifySignedRequest } from "@/lib/envelope";
import { jsonError, jsonErrorFor, jsonOk, logEvent } from "@/lib/errors";
import { requireJsonContentType } from "@/lib/guard";
import { AgentSearchSchema } from "@/lib/schemas";
import { utcDayKey } from "@/lib/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// The upstream fetch is bounded at 25 s; 30 s leaves headroom to answer.
export const maxDuration = 30;

export async function POST(req: Request): Promise<Response> {
  const contentType = requireJsonContentType(req);
  if (contentType) return contentType;

  const ctx = getTrackerContext();
  const path = new URL(req.url).pathname;
  // The default 64 KiB cap: the schema bounds the body to a few hundred bytes.
  const body = await readBody(req);
  if (!body.ok) return body.response;
  const guard = await verifySignedRequest(req, body.text, ctx, { sessionRequired: true });
  if (!guard.ok) return guard.response;
  const parsed = parseJsonBody(body.text, AgentSearchSchema, path);
  if (!parsed.ok) return parsed.response;

  // The signing machine must itself be bound (active) to an account — its
  // session alone is not account membership (same rule as the completions route).
  const owner = await ctx.store.getActiveAccountForInstallation(guard.installationId);
  if (!owner) {
    return jsonErrorFor("unknown_machine", "no active machine with that id");
  }

  // Fail closed on a misconfigured server BEFORE taking allowance: a refused
  // search must not burn the account's paid quota. The key sent to the
  // search address is the model key, so it may only leave this server while
  // the model upstream is Z.ai — on any other origin it is another
  // provider's key, and fetch is never called.
  const key = (process.env.MODEL_API_KEY ?? "").trim();
  if (!key) {
    logEvent("error", { code: "search_not_configured", path, reason: "no_api_key" });
    return jsonErrorFor("search_not_configured", "web search is not configured");
  }
  if (new URL(agentUpstreamUrl()).origin !== AGENT_SEARCH_HOST) {
    logEvent("error", { code: "search_not_configured", path, reason: "upstream_not_z_ai" });
    return jsonErrorFor("search_not_configured", "web search is not configured");
  }

  const now = ctx.now();
  const dayKey = utcDayKey(now);
  const allowance = await ctx.store.takeAgentAllowance(owner.userId, dayKey, agentDailyLimit(), now);
  if (!allowance.ok) {
    // Seconds until the next UTC midnight, when the day's allowance resets.
    const res = jsonError(429, "rate_limited", "daily agent allowance exhausted; retry after UTC midnight", true);
    res.headers.set("retry-after", String(retryAfterSeconds(dayKey, now)));
    return res;
  }

  // Only the validated query is forwarded as the client wrote it, plus the
  // ONE client number that travels: `count`, taken from the validated
  // max_results (or its default). The address, the engine and the key are
  // the server's; the strict schema rejected every other client field at
  // parse time.
  const { query } = parsed.value;
  const count = parsed.value.max_results ?? AGENT_SEARCH_DEFAULT_RESULTS;
  // The server's own deadline, kept apart from the caller's signal because
  // WHICH of the two ended a failed call decides who keeps the unit.
  const deadline = AbortSignal.timeout(AGENT_SEARCH_TIMEOUT_MS);
  // A caller that hung up keeps its unit. The upstream may already have
  // billed the owner for a search nobody waited for, and a refund would let
  // a client search for free — sign, let the server call, hang up, repeat —
  // outside the day's cap.
  //
  // `!deadline.aborted` is essential. The app's own request timeout equals
  // the server's and starts a little earlier, so on a slow upstream the
  // caller is ALWAYS the one who closes first: by the time the deadline
  // fires, req.signal is aborted too. Without the clause every such call
  // would pass for a hang-up and keep its unit — an upstream outage would
  // drain the day's allowance call by call, which is exactly what the refund
  // exists to prevent.
  const callerHungUp = () => req.signal.aborted && !deadline.aborted;
  let upstream: Response;
  try {
    upstream = await fetch(AGENT_SEARCH_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ search_engine: "search-prime", search_query: query, count }),
      // A redirect can never carry the key to another host: it fails here as
      // a fetch error instead (the unit goes back below).
      redirect: "error",
      // Abort on client disconnect OR the 25 s upstream deadline.
      signal: AbortSignal.any([req.signal, deadline]),
    });
  } catch {
    // Never log the error object: it could carry request detail. The key and
    // both bodies stay out of every log line (F3).
    logEvent("error", { code: "upstream_error", path, reason: "fetch_failed", clientAborted: req.signal.aborted, deadline: deadline.aborted });
    // Who ended the call decides the unit (callerHungUp above): every end
    // but the caller's own gives it back.
    if (!callerHungUp()) await ctx.store.refundAgentAllowance(owner.userId, dayKey);
    return jsonErrorFor("upstream_error", "search upstream request failed", true);
  }
  if (!upstream.ok) {
    // The status only: the error body is never read, never logged.
    logEvent("error", { code: "upstream_error", path, status: upstream.status });
    await ctx.store.refundAgentAllowance(owner.userId, dayKey);
    return jsonErrorFor("upstream_error", `search upstream returned ${upstream.status}`, true);
  }
  let reply: unknown;
  try {
    reply = await upstream.json();
  } catch {
    // The body is read on the same signal, so a hang-up or the deadline can
    // end the read too. Why it failed — by the same test as the refund.
    const reason = callerHungUp() ? "caller_hung_up" : deadline.aborted ? "deadline" : "not_json";
    logEvent("error", { code: "upstream_error", path, reason });
    if (!callerHungUp()) await ctx.store.refundAgentAllowance(owner.userId, dayKey);
    return jsonErrorFor("upstream_error", "search upstream returned a non-JSON body", true);
  }
  // A 200 is not success on its own: a body with no search_result array (an
  // error object, a bare string, null) answered nothing — a failed call.
  const items = searchResultsOf(reply);
  if (!items) {
    logEvent("error", { code: "upstream_error", path, reason: "no_search_result" });
    await ctx.store.refundAgentAllowance(owner.userId, dayKey);
    return jsonErrorFor("upstream_error", "search upstream returned no search result", true);
  }

  // At most `count` items, in the upstream's order, and each must earn its
  // place with a plain http(s) link. An empty list — or one where nothing
  // survives — is still an answered (and billed) call: no refund.
  const considered = items.slice(0, count);
  const results: SearchResult[] = [];
  for (const item of considered) {
    const result = toSearchResult(item);
    if (result) results.push(result);
  }
  // How many of the items considered were not forwarded — a count, never
  // content. Items beyond `count` were never considered, so they do not count.
  return jsonOk({ results, dropped: considered.length - results.length });
}

// ---------------------------------------------------------------------------
// Reply mapping. The upstream JSON is untrusted input (another provider's):
// every field is read as unknown and checked before anything is forwarded.

/** The one shape this route forwards. */
interface SearchResult {
  title: string;
  url: string;
  snippet: string;
  site: string;
  published: string;
}

/** Forwarded length of each text field, in code points. */
const TITLE_MAX = 300;
const SNIPPET_MAX = 1500;
const SITE_MAX = 120;
const PUBLISHED_MAX = 40;
/** Longest link accepted. */
const LINK_MAX = 2000;

/** What no link may carry: whitespace, a control character or a format
 *  character (zero-width marks, bidi controls, a soft hyphen) — each is
 *  invisible in the address a person checks, and the URL parser ignores
 *  some (a tab inside the host), so the RAW string is checked. */
const UNREADABLE_LINK = /[\s\p{Cf}\p{Cc}]/u;

// C0 (U+0000–U+001F), DEL and C1 (U+007F–U+009F).
const CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F]/g;

/** An unpaired UTF-16 surrogate: half of an emoji pair, left behind when the
 *  upstream cut a text mid-character. JSON.stringify writes one as a \udXXX
 *  escape, which the app's strict parser refuses — one such title would lose
 *  the whole reply. Without the g flag for test(), with it for replace().
 *  (String.prototype.toWellFormed does the same, but needs a newer Node than
 *  this code should depend on.) */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_ALL = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** `value`'s fields, or null when it is not an object. */
function fieldsOf(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

/** The success shape: an object with a `search_result` array. Null for
 *  anything else. */
function searchResultsOf(reply: unknown): unknown[] | null {
  const results = fieldsOf(reply)?.search_result;
  return Array.isArray(results) ? results : null;
}

/** One upstream item reduced to the five forwarded fields — or null, when
 *  it is not forwarded at all: not an object, or its link fails safeLink. */
function toSearchResult(item: unknown): SearchResult | null {
  const raw = fieldsOf(item);
  if (!raw) return null;
  const url = safeLink(raw.link);
  if (url === null) return null;
  return {
    title: cleanText(raw.title, TITLE_MAX),
    url,
    snippet: cleanText(raw.content, SNIPPET_MAX),
    site: cleanText(raw.media, SITE_MAX),
    published: cleanText(raw.publish_date, PUBLISHED_MAX),
  };
}

/** The one field that decides whether an item is forwarded. Its link must
 *  be a plain http(s) address. The backslash is refused on the RAW string:
 *  URL parsers disagree on `https://a\@b/`, so a parsed check alone could
 *  see another host than the client will. A user name or password
 *  (`https://user:pass@host/`) is refused because it shows one host and
 *  names another — and so is anything invisible in it (UNREADABLE_LINK). */
function safeLink(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > LINK_MAX) return null;
  if (value.includes("\\")) return null;
  if (UNREADABLE_LINK.test(value)) return null;
  // Not well-formed UTF-16: forwarding it would put a \udXXX escape in the
  // reply (the same reason cleanText repairs text; a link is not repaired).
  if (LONE_SURROGATE.test(value)) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username !== "" || url.password !== "") return null;
  return value;
}

/** An upstream text field as forwarded: FIRST made well-formed (an unpaired
 *  surrogate becomes U+FFFD), then control characters become spaces, the
 *  result is trimmed and cut to `max` CODE POINTS. Absent, or not a
 *  string: "". */
function cleanText(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  const text = value.replace(LONE_SURROGATE_ALL, "\uFFFD").replace(CONTROL_CHARS, " ").trim();
  // Cut by code point, stopping at the bound: a UTF-16 slice could end
  // inside a surrogate pair and hand the client half a character.
  let out = "";
  let points = 0;
  for (const point of text) {
    if (points === max) return out;
    out += point;
    points += 1;
  }
  return out;
}
