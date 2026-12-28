// Invitation codes the website hands out (migration 0020, ADR-053): the
// first accounts open to anyone, then sign-up only with an invite, and
// every account owns ten single-use codes to give away.
//
// Server-side only (node:crypto): the shapes and the display form live in
// lib/invite-code.ts, which pages may import.

import { randomBytes } from "node:crypto";
import { INVITE_CODE_ALPHABET, INVITE_CODE_LENGTH } from "@/lib/invite-code";
import type { TrackerContext } from "@/lib/context";
import { logEvent } from "@/lib/errors";
import type { AccountInviteCreate } from "@/lib/store";

/** One fresh code: ten characters, uniform over the 31-letter alphabet.
 *  Rejection sampling — 256 is not a multiple of 31, and a plain modulo
 *  would favour the first few letters. */
export function randomInviteCode(): string {
  const out: string[] = [];
  while (out.length < INVITE_CODE_LENGTH) {
    for (const byte of randomBytes(16)) {
      if (byte >= INVITE_CODE_ALPHABET.length * 8) continue; // 248..255: rejected
      out.push(INVITE_CODE_ALPHABET[byte % INVITE_CODE_ALPHABET.length]!);
      if (out.length === INVITE_CODE_LENGTH) break;
    }
  }
  return out.join("");
}

/** An account's ten codes, made the first time anyone asks for them: a
 *  new account at its sign-up, an account that existed before this
 *  migration at its first look at the dashboard. Idempotent — an account
 *  that already owns codes gets nothing more (ten total, used or not).
 *  A code already in the table (a collision of random codes, or a retry)
 *  is skipped and another is drawn for it. */
export async function ensureAccountInvites(ctx: TrackerContext, userId: string, now: number): Promise<void> {
  const have = await ctx.store.listAccountInvites(userId);
  if (have.length > 0) return;
  const want = ctx.accountInvitesPerUser;
  let made = 0;
  for (let attempt = 0; attempt < 3 && made < want; attempt++) {
    const recs: AccountInviteCreate[] = Array.from({ length: want - made }, () => ({
      code: randomInviteCode(),
      ownerUserId: userId,
      createdAt: now,
    }));
    made += await ctx.store.insertAccountInvites(recs);
  }
  if (made < want) {
    logEvent("warn", { event: "account_invites_short", userId, made, want });
  }
}
