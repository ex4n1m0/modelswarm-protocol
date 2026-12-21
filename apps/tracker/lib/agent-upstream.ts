// The agent proxy routes' shared env reading (POST /account/agent/completions
// and /account/agent/search): the daily allowance, the paid model upstream,
// and the 429's Retry-After. All read per request, so a changed env needs no
// restart and tests can set it.

import { AGENT_DAILY_LIMIT, AGENT_UPSTREAM_URL } from "@/lib/constants";
import { logEvent } from "@/lib/errors";

/// Env allowance parse — missing or non-positive falls back to the frozen
/// default (mirrors fairThreshold in the peer routes; never 0, which would
/// refuse every call).
export function agentDailyLimit(): number {
  const parsed = Number.parseInt(process.env.AGENT_DAILY_LIMIT ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : AGENT_DAILY_LIMIT;
}

/// The paid upstream for this deployment: env AGENT_UPSTREAM_URL when it is
/// an https URL, else the default in constants. Anything else — a typo, a
/// plain-http host — is ignored with a log line rather than trusted, because
/// the key travels to this URL. Read per request (like agentDailyLimit), so
/// a changed env needs no restart and tests can set it.
export function agentUpstreamUrl(): string {
  const raw = (process.env.AGENT_UPSTREAM_URL ?? "").trim();
  if (raw) {
    try {
      const url = new URL(raw);
      if (url.protocol === "https:") return url.toString();
      logEvent("warn", { code: "agent_upstream_url_ignored", reason: "not_https" });
    } catch {
      logEvent("warn", { code: "agent_upstream_url_ignored", reason: "not_a_url" });
    }
  }
  return AGENT_UPSTREAM_URL;
}

/** Seconds until the next UTC midnight — when the day's agent allowance
 *  resets — for a 429's Retry-After header. Never below 1: a caller refused
 *  in the day's last second is told to retry in one, not "now". */
export function retryAfterSeconds(dayKey: string, now: number): number {
  const dayStartMs = Date.parse(`${dayKey}T00:00:00.000Z`);
  return Math.max(1, Math.ceil((dayStartMs + 24 * 60 * 60 * 1000 - now) / 1000));
}
