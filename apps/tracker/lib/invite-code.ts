// Invitation-code shapes (migration 0020, ADR-053) — pure, importable by
// browser code: no node:crypto here (the generator is lib/invites.ts).
//
// A code is ten characters out of 31 capitals and digits — I, L, O, 0 and 1
// left out so a person reading one aloud cannot mistake them — shown in
// two groups of five ("K7M29-QXD4T") and stored without the dash. It is
// single use: one code admits one new account.

export const INVITE_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const INVITE_CODE_LENGTH = 10;

/** What a typed code may look like after normalising: capitals and digits
 *  only, 8–32 of them (the stored form is exactly ten; the route looks any
 *  other shape up and finds nothing — one answer for every bad code). */
const INVITE_CODE_SHAPE = /^[A-Z0-9]{8,32}$/;

/** A code as a person typed it, in the form the store keeps: trimmed,
 *  upper-cased, spaces and dashes removed. "" when it cannot be a code. */
export function normalizeInviteCode(input: string): string {
  const code = input.trim().toUpperCase().replace(/[\s-]+/g, "");
  return INVITE_CODE_SHAPE.test(code) ? code : "";
}

/** For reading aloud and for a link: XXXXX-XXXXX. */
export function formatInviteCode(code: string): string {
  return code.length === INVITE_CODE_LENGTH ? `${code.slice(0, 5)}-${code.slice(5)}` : code;
}
