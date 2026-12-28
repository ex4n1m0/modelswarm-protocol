// POST /api/v1/account/signup — create a website account (user name + scrypt
// password) and log in immediately (14-day HttpOnly msw_session cookie).
// Gated by the ACCOUNT_SIGNUP_OPEN flag (default closed; the owner flips it
// at deploy). Since ADR-053 (migration 0020): the first ACCOUNT_OPEN_SEATS
// accounts (ten) may be created without an invitation; from then on a
// sign-up needs an unused invitation code (`inviteCode`), and every new
// account owns ten single-use codes (lib/invites.ts). Rate class "account"
// (20/min/IP) is checked before any parse or storage write via
// guardPublicBody. The password must pass the account rule
// (lib/password-policy.ts): a weak one is answered 400 invalid_body with the
// rule's sentence. The account count and the invite check come before the
// rule (cheap; the rule costs zxcvbn, the hash scrypt). An open-seat
// sign-up re-checks the count inside the insert (createAccountUserWithin:
// one transaction in Pg, synchronous in MemoryStore) so concurrent
// sign-ups cannot pass the last seat. The response body never contains the
// session token — only the Set-Cookie header carries it. If the user row
// lands but the session mint fails, the signup STILL succeeds
// (201, signedIn:false, no cookie) — the account exists and can log in
// normally.

import { jsonErrorFor, jsonOk, logEvent } from "@/lib/errors";
import { guardPublicBody, requireJsonContentType } from "@/lib/guard";
import { hashPassword } from "@/lib/passwords";
import { passwordProblem } from "@/lib/password-policy";
import { sessionIssueCookie, withSessionCookie } from "@/lib/account-auth";
import { AccountSignupSchema } from "@/lib/schemas";
import { randomId128, randomToken } from "@/lib/crypto";
import { USER_SESSION_TTL_MS } from "@/lib/constants";
import { normalizeInviteCode } from "@/lib/invite-code";
import { ensureAccountInvites } from "@/lib/invites";
import type { AccountInviteRecord } from "@/lib/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** MemoryStore's marker error or Pg's unique_violation (23505). */
function isDuplicateAccount(err: unknown): boolean {
  if (err instanceof Error && err.message === "name_taken") return true;
  return typeof err === "object" && err !== null && (err as { code?: string }).code === "23505";
}

export async function POST(req: Request): Promise<Response> {
  const contentType = requireJsonContentType(req);
  if (contentType) return contentType;
  const guarded = await guardPublicBody(req, AccountSignupSchema, "account");
  if (!guarded.ok) return guarded.response;
  const { ctx, body } = guarded;

  // Before the password rule: the rule runs the estimator, which costs real
  // CPU, and while sign-up is closed nobody needs it (a security review
  // finding, 2026-12-20).
  if (!ctx.accountSignupOpen) {
    return jsonErrorFor("signup_closed", "account signup is currently closed");
  }

  // Who may sign up (ADR-053): while fewer than the open seats exist,
  // anyone; from then on an unused invitation code is needed. A code
  // offered while seats remain is still honoured — validated and taken —
  // so an inviter sees it used and a bad code gets one answer either way.
  const seatsLeft = (await ctx.store.countAccounts()) < ctx.accountOpenSeats;
  const offered = body.inviteCode !== undefined && body.inviteCode.trim() !== "";
  let invite: AccountInviteRecord | null = null;
  if (offered) {
    const code = normalizeInviteCode(body.inviteCode ?? "");
    invite = code ? await ctx.store.getAccountInvite(code) : null;
    if (!invite || invite.usedAt !== null) {
      return jsonErrorFor("invite_invalid", "that invite code is not valid or has already been used");
    }
  } else if (!seatsLeft) {
    return jsonErrorFor("invite_required", "sign-up is by invitation now — ask someone who has an account for an invite code");
  }

  // The password rule, answered like any other invalid body — but with its
  // own sentence, which the schema cannot carry (parseJsonBody reports an
  // issue count), and with the user name, which only both fields allow.
  const weak = passwordProblem(body.password, body.userName);
  if (weak) return jsonErrorFor("invalid_body", weak);

  if (await ctx.store.getAccountUserByName(body.userName)) {
    return jsonErrorFor("name_taken", "an account with that user name already exists");
  }

  const passwordHash = await hashPassword(body.password);
  const userId = randomId128();
  const now = ctx.now();
  const displayName = body.displayName ?? body.userName;
  const record = { userId, userName: body.userName, passwordHash, displayName, createdAt: now };

  if (invite) {
    // Take the invitation BEFORE the account row is written: the claim is
    // one conditional update, so two sign-ups racing on one code cannot
    // both get through. A sign-up that then fails (a lost user-name race)
    // puts the code back.
    const took = await ctx.store.useAccountInvite(invite.code, userId, now);
    if (!took) return jsonErrorFor("invite_invalid", "that invite code is not valid or has already been used");
    try {
      await ctx.store.createAccountUser(record);
    } catch (err) {
      try {
        await ctx.store.releaseAccountInvite(invite.code, userId);
      } catch (releaseErr) {
        logEvent("error", {
          event: "account_signup_invite_release_failed",
          userId,
          reason: releaseErr instanceof Error ? releaseErr.message : "unknown",
        });
      }
      // Lost the uniqueness race — same answer as the check above.
      if (isDuplicateAccount(err)) {
        return jsonErrorFor("name_taken", "an account with that user name already exists");
      }
      throw err;
    }
  } else {
    // No code: the seat count and the insert are ONE step, the count
    // re-checked inside it — two sign-ups racing for the last open seat
    // cannot both get it. A request that loses gets the same sentence a
    // full house gives at the start.
    const created = await ctx.store.createAccountUserWithin(record, ctx.accountOpenSeats);
    if (created === "seats_full") {
      return jsonErrorFor("invite_required", "sign-up is by invitation now — ask someone who has an account for an invite code");
    }
    if (created === "name_taken") {
      return jsonErrorFor("name_taken", "an account with that user name already exists");
    }
  }

  // The account's own ten invitation codes (ADR-053). A failure here does
  // not undo the account — the same rule as the session mint below; the
  // dashboard makes them on its first look (ensureAccountInvites).
  try {
    await ensureAccountInvites(ctx, userId, now);
  } catch (err) {
    logEvent("error", { event: "account_signup_invites_failed", userId, reason: err instanceof Error ? err.message : "unknown" });
  }

  // Auto-login: mint the session the cookie will carry. A mint failure is
  // NOT a signup failure — report the account without a cookie.
  const token = randomToken();
  try {
    await ctx.store.createUserSession({
      token,
      userId,
      createdAt: now,
      expiresAt: now + USER_SESSION_TTL_MS,
    });
  } catch (err) {
    logEvent("error", { event: "account_signup_session_mint_failed", userId, reason: err instanceof Error ? err.message : "unknown" });
    return jsonOk({ userId, userName: body.userName, displayName, signedIn: false }, 201);
  }
  logEvent("info", { event: "account_signup", userId });
  return withSessionCookie(
    jsonOk({ userId, userName: body.userName, displayName, signedIn: true }, 201),
    sessionIssueCookie(token),
  );
}
