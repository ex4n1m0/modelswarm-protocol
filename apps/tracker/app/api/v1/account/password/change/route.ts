// POST /api/v1/account/password/change — a signed-in person's own password
// change (ADR-053; the owner's order of 2026-12-28).
//
// What it does, in this order: the current password is verified like a
// sign-in (a wrong one is 401 invalid_credentials and counts towards a
// per-account failure bucket, so a stolen cookie cannot guess at speed); the
// new password must pass the account rule and differ from the current one;
// the account's machines are ended (endAccountDevices — their next heartbeat
// shows the sign-in card); the new hash is set — setAccountUserPassword also
// deletes every user_sessions row of the account, this session's included,
// because a password that changed must not leave a cookie or a machine
// alive; and the cookie is cleared.
//
// A password change re-keys the account: the account key every machine and
// the browser derive from the password (Argon2id) is what the account's room
// is stretched from, so after the change every computer signs in again with
// the new password and the room starts fresh. The dashboard says so before
// the person presses the button.

import { jsonErrorFor, jsonOk, logEvent } from "@/lib/errors";
import { guardAccountRequest, requireJsonContentType } from "@/lib/guard";
import { requireAccountUser, sessionCookieHeader, withSessionCookie } from "@/lib/account-auth";
import { parseJsonBody } from "@/lib/envelope";
import { AccountPasswordChangeSchema } from "@/lib/schemas";
import { hashPassword, verifyPassword } from "@/lib/passwords";
import { passwordProblem } from "@/lib/password-policy";
import { LOGIN_FAILURES_PER_NAME_PER_MINUTE } from "@/lib/constants";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request): Promise<Response> {
  const contentType = requireJsonContentType(req);
  if (contentType) return contentType;
  const guarded = await guardAccountRequest(req);
  if (!guarded.ok) return guarded.response;
  const ctx = guarded.ctx;
  const auth = await requireAccountUser(req, ctx);
  if (!auth.ok) return auth.response;

  const parsed = parseJsonBody(guarded.text, AccountPasswordChangeSchema, new URL(req.url).pathname);
  if (!parsed.ok) return parsed.response;
  const { currentPassword, newPassword } = parsed.value;

  // The failure bucket is the account's own (a cookie is free to steal; the
  // current password is not a thing to let a holder guess at speed).
  const bucket = `pwchange-fail:${auth.userId}`;
  if (ctx.limiter.reached(bucket, LOGIN_FAILURES_PER_NAME_PER_MINUTE)) {
    return jsonErrorFor("rate_limited", "rate limit exceeded", true);
  }

  const user = await ctx.store.getAccountUserById(auth.userId);
  if (!user || !(await verifyPassword(currentPassword, user.passwordHash))) {
    ctx.limiter.hit(bucket, LOGIN_FAILURES_PER_NAME_PER_MINUTE);
    logEvent("warn", { event: "account_password_change_failed", userId: auth.userId });
    return jsonErrorFor("invalid_credentials", "the current password is not right");
  }

  const weak = passwordProblem(newPassword, user.userName);
  if (weak) return jsonErrorFor("invalid_body", weak);
  if (newPassword === currentPassword) {
    return jsonErrorFor("invalid_body", "The new password must be different from the current one.");
  }

  const now = ctx.now();
  // The machines go first (as the admin reset does): a failure between the
  // steps leaves the old password valid with the machines ended — each signs
  // in again with it — never a new password with old machines alive.
  const ended = await ctx.store.endAccountDevices(user.userId, now);
  const passwordHash = await hashPassword(newPassword);
  // Also deletes every user_sessions row of the account (this session's too).
  const set = await ctx.store.setAccountUserPassword(user.userId, passwordHash, now);
  if (!set) return jsonErrorFor("unauthorized", "account session required");
  logEvent("info", { event: "account_password_changed", userId: user.userId, devicesEnded: ended.length });
  return withSessionCookie(jsonOk({ ok: true, devicesEnded: ended.length }), sessionCookieHeader("", 0));
}
