// POST /api/v1/admin/account/reset-password — ops password recovery (no
// self-service reset exists): the owner (X-MSP-Admin) sets a new password
// hash for a known user name. Unknown user name → 404 unknown_machine.
// Since ADR-046 (security review S1) the reset ALSO ends every machine
// binding and device session of the account: a stolen password lets a
// machine join by itself, so a reset that left those bindings alive would
// recover nothing. Each machine shows its sign-in card again.
// The new password must pass the account rule (lib/password-policy.ts): a
// weak one is answered 400 invalid_body with the rule's sentence, BEFORE
// any binding is ended.

import { getTrackerContext } from "@/lib/context";
import { jsonErrorFor, jsonOk, logEvent } from "@/lib/errors";
import { guardAdminBody, requireAdmin } from "@/lib/guard";
import { hashPassword } from "@/lib/passwords";
import { passwordProblem } from "@/lib/password-policy";
import { AdminAccountResetSchema } from "@/lib/schemas";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request): Promise<Response> {
  const ctx = getTrackerContext();
  const denied = requireAdmin(req, ctx);
  if (denied) return denied;

  const guarded = await guardAdminBody(req, AdminAccountResetSchema);
  if (!guarded.ok) return guarded.response;
  const { body } = guarded;

  // The password rule (the same check as sign-up): a reset sets the
  // password. Answered before anything is looked up or ended.
  const weak = passwordProblem(body.newPassword, body.userName);
  if (weak) return jsonErrorFor("invalid_body", weak);

  const user = await ctx.store.getAccountUserByName(body.userName);
  if (!user) {
    return jsonErrorFor("unknown_machine", "no account with that user name");
  }
  // The machines go first (security review): a failure between the two
  // steps must leave the bindings ended with the OLD password still valid —
  // each machine then signs in again with it — never bindings alive under
  // a password the owner believes revoked.
  const ended = await ctx.store.endAccountDevices(user.userId, ctx.now());
  const passwordHash = await hashPassword(body.newPassword);
  await ctx.store.setAccountUserPassword(user.userId, passwordHash, ctx.now());
  logEvent("info", { event: "account_password_reset", userId: user.userId, devicesEnded: ended.length });
  return jsonOk({ ok: true, devicesEnded: ended.length });
}
