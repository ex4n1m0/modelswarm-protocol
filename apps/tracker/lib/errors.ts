// Error model per msp-v1 §3.4: machine-readable code, human message,
// retryable flag, and the frozen code -> HTTP status map.

export type ErrorCode =
  | "unauthorized"
  | "unsigned_request"
  | "stale_timestamp"
  | "replayed_nonce"
  | "rate_limited"
  | "payload_too_large"
  | "invalid_body"
  | "unknown_profile"
  | "unknown_request"
  | "unknown_installation"
  | "pending"
  | "forbidden"
  | "revoked"
  | "lease_expired"
  | "no_capability"
  | "ineligible"
  | "balance_exceeded"
  | "name_taken"
  | "invalid_credentials"
  | "signup_closed"
  | "already_bound"
  | "already_claimed"
  | "unknown_machine"
  // Additive (DeepClaw agent completions proxy + web search): the paid-upstream
  // conditions no msp-v1 code covered. Every pre-existing code keeps its
  // frozen status.
  | "model_not_configured"
  | "search_not_configured"
  | "upstream_error"
  // Additive (migration 0017, update orders): an order made again for a
  // machine inside the minute after its last one; and a server whose order
  // table is not there (a database the migration has not reached).
  | "order_too_soon"
  | "orders_unavailable"
  // Additive (migration 0018, browser identities): a registration the
  // index that keeps one website session per chat identity refused —
  // another session registered the same peer id in the same instant. The
  // browser registers again at its next ask, so it is retryable.
  | "identity_taken"
  // Additive (migration 0020, invitation codes, ADR-053): sign-up after the
  // first ten accounts needs an unused invitation code (invite_required),
  // and a code that is unknown or already used is refused (invite_invalid).
  | "invite_required"
  | "invite_invalid";

/** Frozen mapping (msp-v1 §3.4). unknown_profile is 404 on public catalog
 * reads and 400 on request-body validation; call sites pick explicitly. */
export const ERROR_STATUS: Record<ErrorCode, number> = {
  balance_exceeded: 403,
  unauthorized: 401,
  unsigned_request: 401,
  stale_timestamp: 400,
  replayed_nonce: 400,
  rate_limited: 429,
  payload_too_large: 413,
  invalid_body: 400,
  unknown_profile: 400,
  unknown_request: 404,
  unknown_installation: 401,
  pending: 403,
  forbidden: 403,
  revoked: 401,
  lease_expired: 410,
  no_capability: 403,
  ineligible: 403,
  name_taken: 409,
  invalid_credentials: 401,
  signup_closed: 403,
  already_bound: 409,
  already_claimed: 409,
  unknown_machine: 404,
  model_not_configured: 503,
  search_not_configured: 503,
  upstream_error: 502,
  order_too_soon: 429,
  orders_unavailable: 503,
  identity_taken: 409,
  invite_required: 403,
  invite_invalid: 403,
};

export interface JsonErrorBody {
  error: { code: ErrorCode; message: string; retryable: boolean };
}

export function errorBody(code: ErrorCode, message: string, retryable = false): JsonErrorBody {
  return { error: { code, message, retryable } };
}

/**
 * Build a JSON error Response. `status` is explicit because two codes are
 * context-sensitive (unknown_profile 400 vs 404 per msp-v1 §3.1/§3.3).
 */
export function jsonError(
  status: number,
  code: ErrorCode,
  message: string,
  retryable = false,
): Response {
  return new Response(JSON.stringify(errorBody(code, message, retryable)), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Error Response using the frozen status for `code`. */
export function jsonErrorFor(code: ErrorCode, message: string, retryable = false): Response {
  return jsonError(ERROR_STATUS[code], code, message, retryable);
}

/** Success JSON Response helper. */
export function jsonOk(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Attach Cache-Control: no-store (hub lookup/drain responses carry per-peer
 *  opaque records and must never be held by shared caches; mirrors reference). */
export function noStore(res: Response): Response {
  res.headers.set("cache-control", "no-store");
  return res;
}

// Structured logging that can never carry request bodies (F3 / ADR-001).
type LogFields = Record<string, string | number | boolean | null | undefined>;
export function logEvent(level: "info" | "warn" | "error", fields: LogFields): void {
  const line = JSON.stringify({ ts: new Date().toISOString(), level, ...fields });
  if (level === "error") console.error(line);
  else console.log(line);
}
