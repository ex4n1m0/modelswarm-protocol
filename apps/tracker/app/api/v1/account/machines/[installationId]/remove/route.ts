// POST /api/v1/account/machines/[installationId]/remove — one machine of the
// account removes another from the list (release 0.21.0).
//
// The owner (2026-12-26): "add the ability to remove computers from the
// list of linked computers, once removed the computers, they can be added
// again as soon as the user login with the same user name and password, the
// ability to remove is for situations where that machine will never be
// online again." And their ruling of 2026-12-23: a returning computer does
// not keep its custom name.
//
// So a removed machine is out whole. Every device session of it is ended,
// so the first thing its app does is sign in again, with the account's user
// name and password; until it does, it is nobody's machine. Its label is
// dropped, so that the sign-in brings the SAME row back unnamed, and the
// heartbeat's displayName names it. Its row is revoked, by the website's
// revoke's own write — which clears its pending update order with it (0017).
// Nothing is deleted: the row stays as history, room moves and all (0014).
//
// The writes go in exactly that order, so that no failure leaves the shadow
// this release fixes — a session outliving its binding:
//   1. The sessions, first, while the row can still vouch for them. That
//      write ends them only while the row is still this account's active one
//      (the condition is inside it: store.expireInstallationSessions), so a
//      machine that has just moved to another account keeps its new ones.
//   2. The name.
//   3. The row, LAST: the change everyone sees. A failure before it leaves
//      a machine that has to sign in again, in an account that still holds
//      it — and an owner who can simply ask again.
// A failure in any of the three is one error line (ids only) and a 500.
//
// Auth is exactly the update order's stack (guardPeerRequest: the MSP1
// signed envelope + the x-msp-session, the body cap, the per-installation
// rate bucket), behind the content-type gate. WHO may remove WHOM: the
// target in the path and the signing machine must both be active rows of
// one account, and a machine removing ITSELF is refused here (400), as that
// route refuses a machine ordering itself — its own person has the website.
// An unknown target, a machine of another account, a revoked one, and a
// caller with no active binding all answer the same 404 unknown_machine (no
// existence oracle); a second removal of one machine is that 404.
//
// Unlike the order, who may remove whom is not decided inside one write:
// the route composes writes that each already exist, so the two active rows
// are read first. The first write carries its own condition all the same,
// so a machine that leaves the account between those reads and the writes
// loses no session of its new account. revokeAccountMachine answers true
// for this user's revoked row too, so such a request ends 200, having ended
// nothing: from this account's side the machine is out, which is the ask.
//
// Every answer but the guard's own leaves a line: the removal, and each
// refusal with its reason — ids only, never a body or a token. A path
// segment that fails the shape gate is not logged: it is whatever a caller
// wrote.

import { jsonError, jsonErrorFor, jsonOk, logEvent } from "@/lib/errors";
import { guardPeerRequest, requireJsonContentType } from "@/lib/guard";
import { BASE58_ID_PATTERN, MachineRemoveSchema } from "@/lib/schemas";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Removals one ACCOUNT may lose per minute, all its machines together
 *  (2026-12-26): a person removes a computer that will never be online again
 *  — a few, rarely, in one sitting; an agent set loose on the list does not
 *  stop at three. Half the device sign-in's six (ADR-046), because a removal
 *  throws a machine out where a refused sign-in throws nothing out: so an
 *  account of four machines or more is not emptied inside one minute. Keyed
 *  on the account, the thing that would be emptied — a loop that moves from
 *  machine to machine buys nothing. Per warm instance, like every bucket
 *  (lib/ratelimit.ts). */
const REMOVALS_PER_ACCOUNT_PER_MINUTE = 3;

/** The answer when the writes fail partway (review, 2026-12-27): a plain
 *  body, like the relay-ticket and hub-store 503s — a condition outside the
 *  frozen msp-v1 error taxonomy, which has no code for it. */
function removalNotCompleted(): Response {
  return new Response(JSON.stringify({ error: "removal-not-completed" }), {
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
  const guarded = await guardPeerRequest(req, MachineRemoveSchema);
  if (!guarded.ok) return guarded.response;
  const { ctx } = guarded;
  const { installationId } = await params;
  // One line per refusal: the reason, the remover, and the target once it
  // is an id worth logging.
  const refused = (reason: string, withTarget: boolean): void =>
    logEvent("warn", {
      event: "account_machine_remove_refused",
      reason,
      by: guarded.installationId,
      ...(withTarget ? { installationId } : {}),
    });
  // Shape-gate the path param before any store call: oversized garbage must
  // never reach Postgres' varchar(64) (a 500), and Memory and Pg must agree.
  if (!BASE58_ID_PATTERN.test(installationId)) {
    refused("shape", false);
    return jsonErrorFor("unknown_machine", "no active machine with that id");
  }
  if (installationId === guarded.installationId) {
    refused("itself", true);
    return jsonErrorFor("invalid_body", "a machine does not remove itself");
  }
  // Both rows, read before any write (above). The target first: a machine
  // that is not active — never bound, revoked, removed already — is 404
  // before the caller costs a read.
  const owner = await ctx.store.getActiveAccountForInstallation(installationId);
  if (!owner) {
    refused("no_active_row", true);
    return jsonErrorFor("unknown_machine", "no active machine with that id");
  }
  const caller = await ctx.store.getActiveAccountForInstallation(guarded.installationId);
  if (!caller || caller.userId !== owner.userId) {
    refused(caller ? "other_account" : "caller_unbound", true);
    return jsonErrorFor("unknown_machine", "no active machine with that id");
  }
  // Counted only where it would be written: a refusal above is no removal.
  if (!ctx.limiter.hit(`machine-remove:${owner.userId}`, REMOVALS_PER_ACCOUNT_PER_MINUTE)) {
    refused("rate_limited", true);
    return jsonError(429, "rate_limited", "rate limit exceeded", true);
  }
  // The order above: the sessions, while the row is still this account's
  // active one; the name; the row last.
  const now = ctx.now();
  try {
    await ctx.store.expireInstallationSessions(owner.userId, installationId, now);
    await ctx.store.setAccountMachineLabel(owner.userId, installationId, null);
    const revoked = await ctx.store.revokeAccountMachine(owner.userId, installationId);
    if (!revoked) {
      refused("gone", true);
      return jsonErrorFor("unknown_machine", "no active machine with that id");
    }
  } catch {
    // A throw means the row was not revoked — a failure after that would be
    // the revoke's own — so the machine is still the account's, signed out.
    // Ids only: the error's text is the database's to tell.
    logEvent("error", { event: "account_machine_remove_failed", by: guarded.installationId, installationId });
    return removalNotCompleted();
  }
  logEvent("info", {
    event: "account_machine_removed",
    userId: owner.userId,
    by: guarded.installationId,
    installationId,
  });
  return jsonOk({
    removed: true,
    target: installationId,
    removedBy: guarded.installationId,
  });
}
