// Invitation codes the website hands out (migration 0020, ADR-053): the
// first accounts open to anyone, then sign-up only with an invite, and
// every account owns ten single-use codes to give away.
//
// Server-side only (node:crypto): the shapes and the display form live in
// lib/invite-code.ts, which pages may import.

import { randomBytes } from "node:crypto";
import { INVITE_CODE_ALPHABET, INVITE_CODE_LENGTH } from "@/lib/invite-code";
import type { TrackerContext } from "@/lib/context";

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
 *  migration at its first look at the dashboard. The store does it in one
 *  serialized step per owner (fillAccountInvites): a concurrent first look
 *  cannot mint twenty codes, a code already in the table is skipped and
 *  another drawn, and an account that already owns ten gets nothing more
 *  (ten total, used or not). */
export async function ensureAccountInvites(ctx: TrackerContext, userId: string, now: number): Promise<void> {
  await ctx.store.fillAccountInvites(userId, ctx.accountInvitesPerUser, now, randomInviteCode);
}
