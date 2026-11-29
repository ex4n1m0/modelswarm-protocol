// POST /api/v1/account/login — verify user name + scrypt password and mint a
// 14-day HttpOnly msw_session cookie. No user enumeration: unknown user name
// and wrong password produce the BYTE-IDENTICAL 401 invalid_credentials
// body, and timing stays similar by verifying against a dummy hash when
// the user name is unknown. Rate class "account" applies (guardPublicBody),
// and a per-user-name bucket of failed attempts (ADR-046, S6).

import { jsonError, jsonErrorFor, jsonOk, logEvent } from "@/lib/errors";
import { guardPublicBody, requireJsonContentType } from "@/lib/guard";
import { dummyPasswordHash, verifyPassword } from "@/lib/passwords";
import { sessionIssueCookie, withSessionCookie } from "@/lib/account-auth";
import { AccountLoginSchema } from "@/lib/schemas";
import { randomToken } from "@/lib/crypto";
import { LOGIN_FAILURES_PER_NAME_PER_MINUTE, USER_SESSION_TTL_MS } from "@/lib/constants";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request): Promise<Response> {
  const contentType = requireJsonContentType(req);
  if (contentType) return contentType;
  const guarded = await guardPublicBody(req, AccountLoginSchema, "account");
  if (!guarded.ok) return guarded.response;
  const { ctx, body } = guarded;

  // Per account (ADR-046, security review S6): the per-IP bucket above keys
  // on something an attacker chooses freely; the user name is the one thing
  // a guesser must name. Shared with the device login.
  const nameBucket = `login-fail:${body.userName}`;
  if (ctx.limiter.reached(nameBucket, LOGIN_FAILURES_PER_NAME_PER_MINUTE)) {
    return jsonError(429, "rate_limited", "rate limit exceeded", true);
  }

  const user = await ctx.store.getAccountUserByName(body.userName);
  const stored = user ? user.passwordHash : await dummyPasswordHash();
  const ok = await verifyPassword(body.password, stored);
  if (!user || !ok) {
    ctx.limiter.hit(nameBucket, LOGIN_FAILURES_PER_NAME_PER_MINUTE);
    logEvent("warn", { event: "account_login_failed", userId: user?.userId ?? null });
    return jsonErrorFor("invalid_credentials", "invalid user name or password");
  }

  const now = ctx.now();
  const token = randomToken();
  await ctx.store.createUserSession({
    token,
    userId: user.userId,
    createdAt: now,
    expiresAt: now + USER_SESSION_TTL_MS,
  });
  logEvent("info", { event: "account_login", userId: user.userId });
  return withSessionCookie(
    jsonOk({ userId: user.userId, displayName: user.displayName }),
    sessionIssueCookie(token),
  );
}
