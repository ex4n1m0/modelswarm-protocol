// Frozen timing/size constants (msp-v1 §2–§5). All expiry is row-aging
// against these values plus the injected clock — never a timer.

/** Peer lease TTL; must stay within the frozen 60–90 s band (msp-v1 §3.3). */
export const LEASE_TTL_MS = 75_000;

/** Capability/eligibility-lease grace over the issuing lease (msp-v1 §5). */
export const TOKEN_GRACE_MS = 60_000;

/** Relay admission ticket TTL (ADR-038 §3.1 frozen constant):
 *  `expires_at − issued_at` is EXACTLY 600 s. Tickets ride the 15–30 s
 *  heartbeat cadence, survive brief tracker outages for new relayed
 *  circuits, and bound every compromise window to TTL + the ±120 s skew
 *  grace. Serialized ticket length stays ≤ 1024 bytes. */
export const RELAY_TICKET_TTL_MS = 600_000;

/** Hosting-challenge completion deadline. */
export const CHALLENGE_TTL_MS = 120_000;

/** X-MSP-Session lifetime (msp-v1 §2.3). */
export const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

/** Website-account session lifetime (msw_session cookie + user_sessions
 *  row-aging expiry; migration 0008). 14 days since ADR-013 P2 gate (b)
 *  (was 30); rows minted before the change keep their stored expiry. */
export const USER_SESSION_TTL_MS = 14 * 24 * 60 * 60 * 1000;

/** A device session minted or refreshed for an ACCOUNT-bound machine
 *  (ADR-046 — the DeepMulti client's sign-in): 30 days, and every accepted
 *  account heartbeat moves the expiry this far ahead again. A machine that is
 *  online at least once in that span stays signed in; one that is off longer
 *  signs in again. Revocation never waits for it: the dashboard's revoke, or
 *  the machine's own logout, drops the binding, and the directory and the
 *  heartbeat answer 404 from then on. */
export const ACCOUNT_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** Failed sign-ins allowed per account USER NAME per minute, on the website
 *  login and the device login alike (ADR-046, security review S6). The
 *  other buckets key on an IP or an installation — both free to choose —
 *  while the user name is the one thing a guesser must name. */
export const LOGIN_FAILURES_PER_NAME_PER_MINUTE = 5;

/** Sign-up policy (ADR-053; the owner's order of 2026-12-28): the first
 *  SIGNUP_OPEN_ACCOUNTS accounts of the service may be created without an
 *  invitation; from then on a sign-up needs an unused invitation code.
 *  Every account owns ACCOUNT_INVITES_PER_USER single-use codes. Both are
 *  env-tunable (ACCOUNT_OPEN_SEATS, ACCOUNT_INVITES_PER_USER) and counted
 *  against ALL accounts — the owner's own is one of the ten. */
export const SIGNUP_OPEN_ACCOUNTS = 10;
export const ACCOUNT_INVITES_PER_USER = 10;

/** Room moves (ADR-046, migration 0014): a machine changes its room at most
 *  ROOM_MOVES_PER_HOUR times per ROOM_MOVES_WINDOW_MS. A room id can be
 *  computed only by a machine of the account, so moving into a candidate's
 *  room and reading the machine directory is the one way left to find out
 *  which rooms exist — each try costs one heartbeat, and this bounds it.
 *  The window is FIXED: it opens at the machine's first move after the last
 *  one closed and lasts the whole span, used or not. A refused move still
 *  counts; a heartbeat that repeats the stored room, or names no room,
 *  costs nothing — and so does LEAVING (a present null): it is always taken,
 *  never counted, and opens no window, because it tells the caller nothing
 *  about which rooms exist. Not refilled by a new sign-in. */
export const ROOM_MOVES_PER_HOUR = 10;
export const ROOM_MOVES_WINDOW_MS = 60 * 60 * 1000;

/** How far from the server's clock a browser client's registration proof may
 *  be signed (migration 0018), either way: the same ±10 min as the hub's
 *  registrations, for the same reason — a browser's clock drifts, and the
 *  moment in the proof is what keeps an old one from being presented again
 *  later. */
export const BROWSER_PROOF_FRESHNESS_MS = 10 * 60_000;

/** How long a browser's seen-stamp (migration 0018, user_sessions.chat_seen_at)
 *  stays as written before the session route moves it again. The browser asks
 *  for its session about every half minute, and every stamp is a write the
 *  database is billed for: at most one a minute per session is the budget.
 *  A stamp is still never more than a minute old while the browser is open,
 *  so an app that reads it knows a browser is around. */
export const BROWSER_SEEN_STAMP_MS = 60_000;

/** Device enrollment code lifetime. */
export const DEVICE_CODE_TTL_MS = 15 * 60 * 1000;

/** Cooperative session-authorization validity (Phase B metadata endpoint). */
export const SESSION_AUTH_TTL_MS = 10 * 60 * 1000;

/**
 * Hosting-challenge prompt PREFIX. The served value is nonce-bound per
 * challenge instance — `"ModelSwarm readiness challenge <challengeId>"`,
 * optionally `"; greedy-canary sha256:<64 hex>"` when the profile has a
 * pinned possession digest (D16, gate 2026-10-09 / ADR-028 §7; construction
 * frozen in lib/challenge.ts, byte-pinned by
 * protocol/vectors/challenge-prompt-1.json). Deliberately NOT a stored
 * column, so no schema field is prompt-shaped.
 */

// -- write-time retention (T5; row-aging only, no timers — ADR-001) -------
// Write-only/high-churn tables prune themselves at write time using the
// rendezvous-mailbox pattern (bounded + TTL); see lib/store.ts.

/** peer_observations: newest rows kept per peer (240 ≈ 2 h at 30 s cadence). */
export const OBSERVATION_MAX_PER_PEER = 240;
/** peer_observations: hard age cutoff. */
export const OBSERVATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** device_codes / capability_tokens: rows linger this long past expiry
 *  (debugging grace) before write-time pruning. */
export const EXPIRED_ROW_GRACE_MS = 24 * 60 * 60 * 1000;

/** ADR-030 §5: granted-accounting time-decay half-life — 7 days, the
 * frozen INITIAL value (tunable, measurement-informed later; the decay
 * SHAPE is what is frozen). */
export const GRANTED_HALF_LIFE_SECS = 7 * 24 * 60 * 60;

/** ADR-043 fair queueing: default decayed-served tok/s thresholds that earn
 * queue weight 2 and 4 (owner go 2026-10-18; env-tunable via
 * MSP_FAIR_WEIGHT_T2 / MSP_FAIR_WEIGHT_T3 — operator policy, no release). */
export const DEFAULT_FAIR_WEIGHT_T2 = 1;
export const DEFAULT_FAIR_WEIGHT_T3 = 5;

// -- DeepClaw agent completions proxy (POST /account/agent/completions) -----
// The public DeepClaw app's agent makes OpenAI-compatible chat-completion
// calls with a tools array. The owner's ONE paid model API (Venice AI) is
// proxied here so its key never reaches the client: the app authenticates as
// a machine (MSP1 envelope + x-msp-session) and sends only the conversation.

/** Body cap for the agent proxy — larger than the frozen 64 KiB peer cap
 *  because an agent turn carries message history, tool specs and base64
 *  screenshots. 4 MiB is the real ceiling; the schema bounds array lengths. */
export const AGENT_MAX_BODY_BYTES = 4 * 1024 * 1024;

/** Tool definitions one agent turn may carry (the completions body's `tools`
 *  array): a sanity bound, not the security ceiling — that is the body cap.
 *  Raised 64 -> 128 on 2026-12-20: Deeparzak 0.16.1 advertises 69 tools, and
 *  the old bound refused every turn of that release (one schema issue, before
 *  the model was ever asked). */
export const AGENT_MAX_TOOLS = 128;

/** Per-account per-UTC-day agent allowance (env AGENT_DAILY_LIMIT overrides;
 *  missing or non-positive falls back to this default). One unit is one paid
 *  upstream call — a completion or a search — and both agent routes draw
 *  from the same pool. Durable in agent_allowance (migration 0016) — the
 *  in-memory per-minute limiter is per-warm-lambda and explicitly not for
 *  exact quota accounting. */
export const AGENT_DAILY_LIMIT = 300;

/** The owner's paid upstream: an OpenAI-compatible chat-completions URL —
 *  the DEFAULT. A deployment overrides it with env AGENT_UPSTREAM_URL
 *  (https only; the agent route reads it per request). Venice AI was the
 *  first provider; production has pointed at GLM on Z.ai since 2026-12-19. */
export const AGENT_UPSTREAM_URL = "https://api.venice.ai/api/v1/chat/completions";

/** Model id when env MODEL_ID is unset: the default upstream's model
 *  (confirmed to support function calling). The client never sends a model
 *  name — the server injects it. A custom AGENT_UPSTREAM_URL is another
 *  provider and must name its model in MODEL_ID; the route fails closed. */
export const AGENT_MODEL_ID = "deepseek-v4-1-flash-uncensored";

/** Upstream fetch deadline. The route's maxDuration is 60 s; 55 s leaves
 *  headroom to answer before the platform kills the invocation. */
export const AGENT_UPSTREAM_TIMEOUT_MS = 55_000;

// -- DeepClaw agent web search (POST /account/agent/search) ----------------
// The app's agent has a web_search tool; every search asks this second
// proxy route, which calls Z.ai's standalone Web Search API with the SAME
// key as the model upstream (MODEL_API_KEY) — no second key, no new env.

/** Z.ai's Web Search API — the only address the search route ever calls. A
 *  constant, not env: the model key travels to it. */
export const AGENT_SEARCH_URL = "https://api.z.ai/api/paas/v4/web_search";

/** The origin the MODEL upstream (env AGENT_UPSTREAM_URL) must have for
 *  search to be offered. The key sent to AGENT_SEARCH_URL is the model key,
 *  so it is a Z.ai key only while the model upstream is Z.ai; on any other
 *  origin — the default (Venice AI) included — it belongs to another
 *  provider, and the route answers 503 search_not_configured without
 *  calling fetch: no key may ever travel to the wrong host. */
export const AGENT_SEARCH_HOST = "https://api.z.ai";

/** Results one search may ask for (the body's `max_results`: 1..20) and
 *  gets when it asks for nothing. A sanity bound on what is forwarded —
 *  the allowance bounds the cost. */
export const AGENT_SEARCH_MAX_RESULTS = 20;
export const AGENT_SEARCH_DEFAULT_RESULTS = 8;

/** Search upstream fetch deadline. The route's maxDuration is 30 s; 25 s
 *  leaves headroom to answer before the platform kills the invocation. */
export const AGENT_SEARCH_TIMEOUT_MS = 25_000;
