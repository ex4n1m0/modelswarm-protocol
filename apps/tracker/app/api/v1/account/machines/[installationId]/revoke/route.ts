// POST /api/v1/account/machines/[installationId]/revoke — mark one of the
// signed-in user's machines revoked (frees the installation for another
// account to bind), and end that machine's device sessions (release
// 0.21.0). Malformed, not-found, or not-owned ids all answer the same 404
// unknown_machine.

import { jsonErrorFor, jsonOk, logEvent } from "@/lib/errors";
import { guardAccountRequest, requireJsonContentType } from "@/lib/guard";
import { requireAccountUser } from "@/lib/account-auth";
import { BASE58_ID_PATTERN } from "@/lib/schemas";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** The answer when the two writes fail partway: a plain body, like the
 *  relay-ticket and hub-store 503s — a condition outside the frozen msp-v1
 *  error taxonomy, which has no code for it. */
function revokeNotCompleted(): Response {
  return new Response(JSON.stringify({ error: "revoke-not-completed" }), {
    status: 500,
    headers: { "content-type": "application/json" },
  });
}

export async function POST(
  req: Request,
  { params }: { params: Promise<{ installationId: string }> },
): Promise<Response> {
  const contentType = requireJsonContentType(req);
  if (contentType) return contentType;
  const guarded = await guardAccountRequest(req);
  if (!guarded.ok) return guarded.response;
  const auth = await requireAccountUser(req, guarded.ctx);
  if (!auth.ok) return auth.response;

  const { installationId } = await params;
  // Shape-gate the path param before any store call: >64-char garbage must
  // not reach Postgres' varchar(64) (a 500), and Memory/Pg must agree.
  if (!BASE58_ID_PATTERN.test(installationId)) {
    return jsonErrorFor("unknown_machine", "no machine with that id for this account");
  }
  // Release 0.21.0: the machine's sessions end with its binding. They used
  // to outlive it for up to thirty days (ACCOUNT_SESSION_TTL_MS), and a
  // session that outlived its binding left a shadow behind: the machine
  // signed in again, and its sign-out then revoked nothing, because the old
  // session still counted as live (auth/device/logout).
  //
  // Sessions FIRST, then the row — the one order in which no failure leaves
  // that shadow (review, 2026-12-27). The first write ends them only while
  // the row is still THIS account's active one (the condition is inside the
  // write), so the two cases revokeAccountMachine cannot tell apart are
  // safe: a row of this user's that is already revoked (200 again, as
  // before), and an installation that has since joined another account —
  // neither has sessions that are this account's to end.
  try {
    await guarded.ctx.store.expireInstallationSessions(auth.userId, installationId, guarded.ctx.now());
    const ok = await guarded.ctx.store.revokeAccountMachine(auth.userId, installationId);
    if (!ok) {
      return jsonErrorFor("unknown_machine", "no machine with that id for this account");
    }
  } catch {
    // Not revoked — a failure after the revoke would be nothing of ours —
    // so the machine is still the account's, signed out. Ids only: the
    // error's text is the database's to tell.
    logEvent("error", { event: "account_machine_revoke_failed", userId: auth.userId, installationId });
    return revokeNotCompleted();
  }
  logEvent("info", { event: "account_machine_revoke", userId: auth.userId, installationId });
  return jsonOk({ ok: true });
}
