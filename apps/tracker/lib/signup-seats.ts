// The landing's sign-up seats line (owner directive 2026-12-28): how many
// of the first open accounts are left, and that after them sign-up is by
// invitation — the same policy the signup route enforces (ADR-053:
// SIGNUP_OPEN_ACCOUNTS first, then an invite code; the count is the route's
// `openSeats`). Pure and client-safe: the island (app/signup-seats.tsx)
// renders it, the tests pin it.

/** What the line says, in its two parts — the bold lead and the rest. Null
 *  when nothing may be said: sign-up closed by the account server's own
 *  word, or numbers that cannot make a sentence. */
export function seatsLine(
  open: boolean,
  left: number,
  total: number,
): { lead: string; rest: string } | null {
  if (!open || total < 1 || left < 0) return null;
  const accounts = total === 1 ? "account" : "accounts";
  if (left > 0) {
    return {
      lead: `${left} of the first ${total} ${accounts} ${left === 1 ? "is" : "are"} open.`,
      rest: "After that, sign-up is by invitation.",
    };
  }
  return {
    lead: `The first ${total} ${accounts} ${total === 1 ? "is" : "are"} taken.`,
    rest: "Sign-up is by invitation only.",
  };
}
