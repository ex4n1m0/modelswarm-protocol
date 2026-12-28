// GET /api/v1/account/invites — the signed-in account's own invitation
// codes (ADR-053, migration 0020). Ten single-use codes per account: one
// code admits one new account. An account that predates the codes (the
// owner's) makes them on its first look here (ensureAccountInvites). Never
// answers anyone else's codes.

import { jsonOk } from "@/lib/errors";
import { guardAccountRequest } from "@/lib/guard";
import { requireAccountUser } from "@/lib/account-auth";
import { ensureAccountInvites } from "@/lib/invites";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request): Promise<Response> {
  const guarded = await guardAccountRequest(req);
  if (!guarded.ok) return guarded.response;
  const ctx = guarded.ctx;
  const auth = await requireAccountUser(req, ctx);
  if (!auth.ok) return auth.response;

  await ensureAccountInvites(ctx, auth.userId, ctx.now());
  const invites = await ctx.store.listAccountInvites(auth.userId);

  // Who took a used code: the account's user name, nothing else about them.
  const names = new Map<string, string>();
  for (const inv of invites) {
    if (inv.usedAt !== null && inv.usedByUserId && !names.has(inv.usedByUserId)) {
      const user = await ctx.store.getAccountUserById(inv.usedByUserId);
      if (user) names.set(inv.usedByUserId, user.userName);
    }
  }
  return jsonOk({
    invites: invites.map((inv) => ({
      code: inv.code,
      createdAt: inv.createdAt,
      usedAt: inv.usedAt,
      usedBy: inv.usedAt !== null && inv.usedByUserId ? (names.get(inv.usedByUserId) ?? null) : null,
    })),
  });
}
