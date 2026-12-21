// POST /api/v1/account/agent/completions — the DeepClaw agent's model proxy.
//
// The public Windows app's agent makes OpenAI-compatible chat-completion
// calls (a tools array for function calling, vision content parts for
// screenshots). The owner provides ONE paid model API — chosen by env:
// AGENT_UPSTREAM_URL + MODEL_ID (GLM on Z.ai since 2026-12-19; Venice AI
// before) — and its key must NEVER reach the client: the app sends only the
// conversation, and this route injects the model id and the key server-side,
// calls the upstream non-streaming, and passes the completion JSON back (the
// app reads choices[0].message).
//
// Auth is exactly the peer-route stack (MSP1 signed envelope + the
// x-msp-session from auth/device/complete), but the body cap is raised to
// AGENT_MAX_BODY_BYTES (4 MiB): an agent turn carries history + tool specs +
// base64 screenshots, which exceed the frozen 64 KiB peer cap by design.
// Every other route keeps the 64 KiB default. The signing machine must be
// ACTIVE-bound to an account; unbound/revoked answer the same 404
// unknown_machine as the heartbeat (no existence oracle).
//
// Spend is bounded durably BEFORE the paid call: one unit of the account's
// per-UTC-day allowance (agent_allowance, migration 0016; default
// AGENT_DAILY_LIMIT, env-tunable). The take is an atomic upsert-increment, so
// concurrent serverless instances can never overshoot the cap. Exhausted →
// 429 rate_limited + Retry-After (seconds to the next UTC midnight). WHO
// ENDED a failed call then decides the unit: a call the CALLER abandoned (it
// hung up) keeps it — the upstream may have billed the owner for a
// completion nobody waited for — while one that failed on its own (fetch
// error / non-OK / non-JSON, the server's own 55 s deadline included) is
// REFUNDED, so an upstream outage cannot drain the day's allowance and lock
// the account out. The search route (account/agent/search) draws on the same
// allowance under the same rule.
// No key configured → 503 model_not_configured (fail closed, and no allowance
// is burned on a misconfigured server). Upstream failure → 502 upstream_error;
// the upstream status is logged, never the key or any body (F3).

import { agentDailyLimit, agentUpstreamUrl } from "@/lib/agent-upstream";
import {
  AGENT_MAX_BODY_BYTES,
  AGENT_MODEL_ID,
  AGENT_UPSTREAM_TIMEOUT_MS,
  AGENT_UPSTREAM_URL,
} from "@/lib/constants";
import { getTrackerContext } from "@/lib/context";
import { parseJsonBody, readBody, verifySignedRequest } from "@/lib/envelope";
import { jsonError, jsonErrorFor, jsonOk, logEvent } from "@/lib/errors";
import { requireJsonContentType } from "@/lib/guard";
import { AgentCompletionsSchema } from "@/lib/schemas";
import { utcDayKey } from "@/lib/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// The upstream fetch is bounded at 55 s; 60 s leaves headroom to answer.
export const maxDuration = 60;

export async function POST(req: Request): Promise<Response> {
  const contentType = requireJsonContentType(req);
  if (contentType) return contentType;

  const ctx = getTrackerContext();
  const path = new URL(req.url).pathname;
  const body = await readBody(req, AGENT_MAX_BODY_BYTES);
  if (!body.ok) return body.response;
  const guard = await verifySignedRequest(req, body.text, ctx, {
    sessionRequired: true,
    maxBodyBytes: AGENT_MAX_BODY_BYTES,
  });
  if (!guard.ok) return guard.response;
  const parsed = parseJsonBody(body.text, AgentCompletionsSchema, path);
  if (!parsed.ok) return parsed.response;

  // The signing machine must itself be bound (active) to an account — its
  // session alone is not account membership (same rule as the directory).
  const owner = await ctx.store.getActiveAccountForInstallation(guard.installationId);
  if (!owner) {
    return jsonErrorFor("unknown_machine", "no active machine with that id");
  }

  // Fail closed on a misconfigured server BEFORE taking allowance: a missing
  // key must not burn the account's paid quota.
  const key = (process.env.MODEL_API_KEY ?? "").trim();
  if (!key) {
    logEvent("error", { code: "model_not_configured", path });
    return jsonErrorFor("model_not_configured", "model API key is not configured");
  }
  const model = (process.env.MODEL_ID ?? "").trim() || AGENT_MODEL_ID;
  const upstreamUrl = agentUpstreamUrl();
  // A custom upstream is another provider: without its model id the default
  // (the default upstream's model) would be sent to it. Fail closed here,
  // before the allowance is touched — the same rule as the missing key.
  if (upstreamUrl !== AGENT_UPSTREAM_URL && !(process.env.MODEL_ID ?? "").trim()) {
    logEvent("error", { code: "model_not_configured", path, reason: "custom_upstream_without_model_id" });
    return jsonErrorFor("model_not_configured", "a custom model upstream needs MODEL_ID");
  }

  const now = ctx.now();
  const dayKey = utcDayKey(now);
  const allowance = await ctx.store.takeAgentAllowance(owner.userId, dayKey, agentDailyLimit(), now);
  if (!allowance.ok) {
    // Seconds until the next UTC midnight, when the day's allowance resets.
    const dayStartMs = Date.parse(`${dayKey}T00:00:00.000Z`);
    const retryAfter = Math.max(1, Math.ceil((dayStartMs + 24 * 60 * 60 * 1000 - now) / 1000));
    const res = jsonError(429, "rate_limited", "daily agent allowance exhausted; retry after UTC midnight", true);
    res.headers.set("retry-after", String(retryAfter));
    return res;
  }

  // Only the validated conversation is forwarded — never a client-supplied
  // model, key or url (the strict schema rejected those at parse time).
  const value = parsed.value;
  // The server's own deadline, kept apart from the caller's signal because
  // WHICH of the two ended a failed call decides who keeps the unit.
  const deadline = AbortSignal.timeout(AGENT_UPSTREAM_TIMEOUT_MS);
  // A caller that hung up keeps its unit. The upstream may already have
  // billed the owner for a completion nobody waited for, and a refund would
  // let a client get model calls for free — sign, let the server call, hang
  // up, repeat — outside the day's cap.
  //
  // `!deadline.aborted` is essential. The app's own request timeout equals
  // the server's (55 s for the model call) and starts a little earlier, so
  // on a slow upstream the caller is ALWAYS the one who closes first: by the
  // time the deadline fires, req.signal is aborted too. Without the clause
  // every such call would pass for a hang-up and keep its unit — an upstream
  // outage would drain the day's allowance call by call, which is exactly
  // what the refund exists to prevent.
  const callerHungUp = () => req.signal.aborted && !deadline.aborted;
  let upstream: Response;
  try {
    upstream = await fetch(upstreamUrl, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        messages: value.messages,
        ...(value.tools !== undefined ? { tools: value.tools } : {}),
        ...(value.max_tokens !== undefined ? { max_tokens: value.max_tokens } : {}),
        stream: false,
      }),
      // Abort on client disconnect OR the 55 s upstream deadline.
      signal: AbortSignal.any([req.signal, deadline]),
    });
  } catch {
    // Never log the error object: it could carry request detail. The key and
    // both bodies stay out of every log line (F3).
    logEvent("error", { code: "upstream_error", path, reason: "fetch_failed", clientAborted: req.signal.aborted, deadline: deadline.aborted });
    // Who ended the call decides the unit (callerHungUp above): every end
    // but the caller's own gives it back.
    if (!callerHungUp()) await ctx.store.refundAgentAllowance(owner.userId, dayKey);
    return jsonErrorFor("upstream_error", "model upstream request failed", true);
  }
  if (!upstream.ok) {
    logEvent("error", { code: "upstream_error", path, status: upstream.status });
    await ctx.store.refundAgentAllowance(owner.userId, dayKey);
    return jsonErrorFor("upstream_error", `model upstream returned ${upstream.status}`, true);
  }
  let completion: unknown;
  try {
    completion = await upstream.json();
  } catch {
    // The body is read on the same signal, so a hang-up or the deadline can
    // end the read too. Why it failed — by the same test as the refund.
    const reason = callerHungUp() ? "caller_hung_up" : deadline.aborted ? "deadline" : "not_json";
    logEvent("error", { code: "upstream_error", path, reason });
    if (!callerHungUp()) await ctx.store.refundAgentAllowance(owner.userId, dayKey);
    return jsonErrorFor("upstream_error", "model upstream returned a non-JSON body", true);
  }
  return jsonOk(completion);
}
