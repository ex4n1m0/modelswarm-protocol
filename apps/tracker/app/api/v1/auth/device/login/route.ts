// POST /api/v1/auth/device/login (ADR-046) — the DeepMulti client's sign-in.
//
// The DEVICE signs the envelope exactly like /auth/device/complete (MSP1, no
// session yet), so only the holder of the installation key can bind it; the
// body carries the ACCOUNT's user name + password, checked exactly like the
// website's /account/login (scrypt against the stored hash, the dummy hash
// for an unknown user name, the byte-identical 401 for both failures). One
// request therefore proves both sides — the person at the machine knows the
// account, and the machine holds its own key — and the binding is made here:
// no dashboard approval and no pairing code.
//
//   200 {token, expiresAt, account:{userId,userName,displayName}}
//   401 invalid_credentials | 409 already_bound | 429 rate_limited
//   (and the signed-request failures: 401 unsigned/unknown installation,
//    400 stale_timestamp / replayed_nonce, 413)
//
// A machine that is ACTIVE under ANOTHER account is refused (409, the owner's
// masked user name in the message) unless the body says move:true — the
// client's CONFIRMED answer to that refusal. A move revokes the old owner's
// row first; bindMachineToAccount's exclusivity check and the partial unique
// index keep exactly one active owner under any race.
//
// The installation must already be introduced by /auth/device/start (the
// envelope is verified against its registered public key).
//
// Guessing is bounded four ways: the per-IP "account" bucket (the website
// login's), a per-installation bucket below (an attacker holds a key of
// their own and can change IPs), a per-user-name bucket shared with the
// website login (the one thing a guesser must name), and the scrypt cost of
// every attempt.

import { getTrackerContext } from "@/lib/context";
import { randomToken } from "@/lib/crypto";
import { ACCOUNT_SESSION_TTL_MS, LOGIN_FAILURES_PER_NAME_PER_MINUTE } from "@/lib/constants";
import { jsonError, jsonErrorFor, jsonOk, logEvent, noStore } from "@/lib/errors";
import { parseJsonBody, readBody, verifySignedRequest } from "@/lib/envelope";
import { clientIpOf } from "@/lib/ratelimit";
import { dummyPasswordHash, verifyPassword } from "@/lib/passwords";
import { DeviceLoginSchema } from "@/lib/schemas";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Sign-in attempts per installation per minute. A person signs in once (a
 *  move confirmation makes it twice); a script guessing passwords does not. */
const LOGIN_ATTEMPTS_PER_INSTALLATION = 6;

/** Masked account identity for the move confirmation on the client (same
 *  shape as /auth/device/complete's claim prompt): the user name keeps its
 *  first character only (`alice` -> `a***`). */
function maskName(userName: string): string {
  if (userName.length === 0) return "…";
  return `${userName.slice(0, 1)}***`;
}

export async function POST(req: Request) {
  const ctx = getTrackerContext();
  const body = await readBody(req);
  if (!body.ok) return body.response;

  // The envelope is verified first: an unverified caller learns nothing and
  // spends nothing of ours but a signature check.
  const guard = await verifySignedRequest(req, body.text, ctx, { sessionRequired: false });
  if (!guard.ok) return guard.response;

  if (
    !ctx.limiter.hit(`account:${clientIpOf(req)}`, ctx.limits.accountPerIp) ||
    !ctx.limiter.hit(`device-login:${guard.installationId}`, LOGIN_ATTEMPTS_PER_INSTALLATION)
  ) {
    return jsonError(429, "rate_limited", "rate limit exceeded", true);
  }

  const parsed = parseJsonBody(body.text, DeviceLoginSchema, "/api/v1/auth/device/login");
  if (!parsed.ok) return parsed.response;

  // Per account (security review S6): the buckets above key on an IP and an
  // installation — both an attacker chooses freely — while the user name is
  // the one thing a guesser must name. Shared with the website's login.
  const nameBucket = `login-fail:${parsed.value.userName}`;
  if (ctx.limiter.reached(nameBucket, LOGIN_FAILURES_PER_NAME_PER_MINUTE)) {
    return jsonError(429, "rate_limited", "rate limit exceeded", true);
  }

  const user = await ctx.store.getAccountUserByName(parsed.value.userName);
  const stored = user ? user.passwordHash : await dummyPasswordHash();
  const ok = await verifyPassword(parsed.value.password, stored);
  if (!user || !ok) {
    ctx.limiter.hit(nameBucket, LOGIN_FAILURES_PER_NAME_PER_MINUTE);
    logEvent("warn", { event: "device_login_failed", installationId: guard.installationId });
    return jsonErrorFor("invalid_credentials", "invalid user name or password");
  }

  const now = ctx.now();
  const installationId = guard.installationId;
  const active = await ctx.store.getActiveAccountForInstallation(installationId);
  let movedFrom: string | null = null;
  if (active && active.userId !== user.userId) {
    const owner = await ctx.store.getAccountUserById(active.userId);
    const ownerMasked = owner ? maskName(owner.userName) : "unknown";
    if (!parsed.value.move) {
      return jsonErrorFor(
        "already_bound",
        `device is already bound to another account (${ownerMasked})`,
      );
    }
    await ctx.store.revokeAccountMachine(active.userId, installationId);
    movedFrom = ownerMasked;
  }
  // A machine already active under THIS account keeps its row untouched
  // (an owner-set label must survive a repeated sign-in). One it held
  // before, since revoked, comes back with that label.
  if (!active || active.userId !== user.userId) {
    const previous = (await ctx.store.listAccountMachines(user.userId)).find(
      (m) => m.installationId === installationId,
    );
    const bound = await ctx.store.bindMachineToAccount({
      userId: user.userId,
      installationId,
      label: previous ? previous.label : null,
      now,
    });
    if (bound === "already_bound") {
      // Lost a race with another account's sign-in or move: nothing of this
      // one was written beyond the revocation above — answer and stop.
      return jsonErrorFor("already_bound", "device is already bound to another account");
    }
  }

  const expiresAt = now + ACCOUNT_SESSION_TTL_MS;
  const token = randomToken();
  await ctx.store.createSession({ token, installationId, createdAt: now, expiresAt });
  logEvent("info", {
    event: "device_login",
    userId: user.userId,
    installationId,
    movedFrom,
  });
  // The session bearer is in the body: no cache may keep it.
  return noStore(
    jsonOk({
      token,
      expiresAt: new Date(expiresAt).toISOString(),
      account: { userId: user.userId, userName: user.userName, displayName: user.displayName },
    }),
  );
}
