// POST /api/v1/account/browser/register — the browser client registers its
// chat identity on the signed-in website session (migration 0018), so the
// machines of its room can address it: they read it off the machine
// directory, as they read a machine's chat identity (0015). The registration
// lives exactly as long as the session — sign-out, "sign out everywhere" and
// a password reset end it with the row — and nothing on the website adds a
// browser to the account's machines: it is no machine.
//
// One request proves both sides, like the device sign-in (ADR-046). The
// person proved the account by signing in (the msw_session cookie or the
// Bearer token, as on every account route); the browser proves it holds the
// identity's key — an Ed25519 signature over
// "DeepMulti-browser-own-v1|<peerId>|<roomId>|<tsMs>", verified here against
// the public key in the body, which must derive the peer id (the hub's two
// checks, lib/hub-crypto.ts). So a stranger cannot register an identity they
// do not hold, and cannot silence a browser by claiming its peer id.
//
// An identity sits on ONE session: registering a peer id takes it from
// whichever session held it, this account's or another's. Whoever proves the
// key is answered 200, and no answer says who held a peer id before. The
// database keeps the rule itself (0018: a partial unique index on
// user_sessions.chat_peer_id) behind three plain statements — is the session
// live, clear the peer id from every other session, set it on this one —
// which is why it cannot be half-made: the clear is finished before the set
// begins, and the index referees the one race there is. NOT one statement
// with a data-modifying CTE: Postgres runs the sub-statements of WITH
// "concurrently with each other and with the main query", their order
// "unpredictable" — a set that ran before its own clear would find the
// other session's row still live at the index, and every move of a peer id
// would be refused. That race, the one refusal: another session set this
// peer id between this registration's clear and its set — 409
// identity_taken, retryable and never a 500, the set not written. The
// browser registers again (below) and takes the identity in its turn.
//
// THE PROOF BINDS NO ACCOUNT — known and accepted (2026-12-27). It is signed
// over the identity, the room and the moment, nothing else: a registration
// body captured in transit can be presented again, inside its ten minutes,
// by any account that is signed in, and the identity then sits on THAT
// session. That is all it does — the browser's own registration is cleared,
// and it registers again (below) — and whoever can capture the body can
// already do worse.
//
// WHO RE-REGISTERS, AND WHEN. A browser asks for its session (GET
// /api/v1/account/browser/session) and, finding `browser` null or naming
// another peer id than its own, registers again — at most once a minute, its
// own pace (the browser client's: lib/browser/node.ts). A browser that was
// not displaced registers once, when it opens. The tabs of ONE browser share
// its session and its address, and each may register once a minute: that is
// six a minute on the session's bucket below, all taken, and six of the
// address's twenty (guardAccountRequest, the website's other account calls
// included). A seventh tab in the same minute is answered 429, and asks
// again a minute later. Registering the peer id a session already holds is a
// plain registration: the set statement sets it again, and it is 200.
//
//   200 {ok: true}
//   400 invalid_body (not JSON, or a field is not what it should be)
//   400 stale_timestamp | 401 unauthorized | 403 forbidden
//   409 identity_taken | 429 rate_limited
//
// The server learns nothing of what is said in the room: it keeps a peer id,
// a public key, a name, a room id and times.

import { jsonError, jsonErrorFor, jsonOk, logEvent } from "@/lib/errors";
import { guardAccountRequest, requireJsonContentType } from "@/lib/guard";
import { requireAccountUser } from "@/lib/account-auth";
import { parseJsonBody } from "@/lib/envelope";
import { browserIdentityVerified } from "@/lib/hub-crypto";
import { sha256Hex } from "@/lib/crypto";
import { BROWSER_PROOF_FRESHNESS_MS } from "@/lib/constants";
import { AccountBrowserRegisterSchema } from "@/lib/schemas";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Registration attempts per session per minute, on top of the per-IP
 *  "account" bucket (guardAccountRequest): a browser registers when it
 *  opens, and again when its chat node restarts or it was displaced — at
 *  most once a minute per tab (the route's header); a script does not. Every
 *  attempt past the sign-in counts, a refused one included. */
const REGISTER_PER_SESSION_PER_MINUTE = 6;

export async function POST(req: Request): Promise<Response> {
  const contentType = requireJsonContentType(req);
  if (contentType) return contentType;
  const guarded = await guardAccountRequest(req);
  if (!guarded.ok) return guarded.response;
  const auth = await requireAccountUser(req, guarded.ctx);
  if (!auth.ok) return auth.response;

  // The bucket is keyed on the token's digest: the session token is a secret,
  // and it goes no further than the store and this request.
  if (
    !guarded.ctx.limiter.hit(
      `account-browser-register:${sha256Hex(auth.token)}`,
      REGISTER_PER_SESSION_PER_MINUTE,
    )
  ) {
    return jsonError(429, "rate_limited", "rate limit exceeded", true);
  }

  const parsed = parseJsonBody(guarded.text, AccountBrowserRegisterSchema, "/api/v1/account/browser/register");
  if (!parsed.ok) return parsed.response;
  const body = parsed.value;

  const now = guarded.ctx.now();
  if (Math.abs(now - body.tsMs) > BROWSER_PROOF_FRESHNESS_MS) {
    return jsonErrorFor("stale_timestamp", "proof ts outside the ±10 min window");
  }
  // The signature, and that the key derives the peer id it is registered
  // under: one answer for both, as on the hub's routes.
  if (!browserIdentityVerified(body)) {
    return jsonError(403, "forbidden", "proof verification failed (signature, or key does not derive the peer id)");
  }

  const registered = await guarded.ctx.store.registerBrowserIdentity({
    token: auth.token,
    peerId: body.peerId,
    publicKeyB64: body.publicKeyB64,
    name: body.name,
    roomId: body.roomId,
    proofAt: body.tsMs,
    proofSigB64: body.sigB64,
    now,
  });
  // The session is not live — at the store's first look, or gone by its
  // last: the same 401 as a request without one. What a clear before that
  // last look cleared stays cleared; those browsers register again.
  if (registered === "session_gone") {
    return jsonErrorFor("unauthorized", "account session required");
  }
  // The index refused the set: another session set this peer id between
  // this registration's clear and its set (the route's header). Said, so
  // that the race is ever seen at all; the browser registers again at its
  // next ask.
  if (registered === "identity_taken") {
    logEvent("warn", { event: "account_browser_registration_taken", userId: auth.userId, peerId: body.peerId });
    return jsonErrorFor(
      "identity_taken",
      "another session registered this peer id in the same instant; register again later",
      true,
    );
  }
  logEvent("info", { event: "account_browser_registered", userId: auth.userId, peerId: body.peerId });
  return jsonOk({ ok: true });
}
