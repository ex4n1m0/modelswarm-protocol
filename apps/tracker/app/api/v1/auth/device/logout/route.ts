// POST /api/v1/auth/device/logout (ADR-046) — the DeepMulti client's sign-out.
// Signed by the device and carrying its session (guardPeerRequest). The
// machine leaves its account: its ACTIVE binding, whoever holds it, is
// revoked, and the session is aged out (the row stays as the installation's
// census tombstone). From here the directory and the heartbeat answer 404 for
// this installation and every account machine drops it within one poll.
// Idempotent — a machine with no binding, or an already-ended session, still
// answers 200.
//
// The binding is revoked only when this was the installation's LAST live
// session (security review): the request is unconditional, so a sign-out
// that lands after a newer sign-in must not revoke the binding that newer
// session relies on — then only the presented session ends.

import { jsonOk, logEvent } from "@/lib/errors";
import { guardPeerRequest } from "@/lib/guard";
import { DeviceLogoutSchema } from "@/lib/schemas";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request): Promise<Response> {
  const guarded = await guardPeerRequest(req, DeviceLogoutSchema);
  if (!guarded.ok) return guarded.response;
  const { ctx, installationId, sessionToken } = guarded;

  const now = ctx.now();
  await ctx.store.expireSession(sessionToken, now);
  let userId: string | null = null;
  // Another live session of this installation (a newer sign-in that already
  // landed) keeps the binding: it was made for that session.
  if (!(await ctx.store.hasLiveSession(installationId, now))) {
    const active = await ctx.store.getActiveAccountForInstallation(installationId);
    if (active) {
      await ctx.store.revokeAccountMachine(active.userId, installationId);
      userId = active.userId;
    }
  }
  logEvent("info", { event: "device_logout", userId, installationId });
  return jsonOk({ ok: true });
}
