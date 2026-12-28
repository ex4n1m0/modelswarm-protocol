// The landing's sign-in box hands what the person typed to the browser
// client (/remote): the page that derives the room's key from the password,
// and so the page that must hold the password in its own memory.
//
// The box itself sends nothing and keeps nothing (app/sign-in.tsx). It
// leaves the two fields here — in this DOCUMENT's memory — and moves to
// /remote without leaving the document (a client-side navigation: the only
// way memory crosses a page). Nothing else ever carries them: not a
// storage, a cookie, a URL or a log — the browser client's standing rule
// (app/remote/page.tsx).
//
// The hand is taken once, and only while fresh (HANDOFF_FRESH_MS). A move
// that did not happen — a second tab, which cannot take the one tab's lock
// (that page forgets the hand when it says so); a tab closed on the way
// (the box forgets it when its document goes); a move that fell back to a
// whole new document, which has a memory of its own — leaves nothing that
// signs anybody in later. A hand that was left and arrives too late is
// REFUSED, and said to be refused, so the page can say why its form is
// empty. No timer keeps it: the age is judged when the hand is taken (no
// file under lib/ or app/ runs a timer but /remote's page —
// tests/meta.test.ts).
//
// One hand per document, whoever bundles where: the two pages are two
// bundles, and a bundler may copy a small module into each. A symbol of
// the global registry, and a place on the global object, are the same in
// both. It is memory and nothing else: it goes with the document.

export type SignInFields = {
  userName: string;
  password: string;
  /** "signup" when the landing's box was in its create-account mode (ADR-053):
   *  /remote creates the account with these fields instead of signing in. */
  intent?: "signup";
  /** The invitation code the person typed or arrived with — create mode only. */
  inviteCode?: string;
};

/** How long a left hand may be picked up. A move takes a second or two. */
export const HANDOFF_FRESH_MS = 30_000;

export type TakenHand =
  | { kind: "taken"; fields: SignInFields }
  /** Something was left, but too long ago, or by a clock that went
   *  backwards: refused, and gone. */
  | { kind: "stale" }
  /** Nothing was left. */
  | { kind: "none" };

export type SignInHandoff = {
  /** Leave the fields for /remote. What was left before is replaced. */
  leave(fields: SignInFields, atMs: number): void;
  /** Take them — once, and only while fresh. Afterwards nothing is left,
   *  whatever came back. */
  take(atMs: number): TakenHand;
  /** Forget what was left. */
  clear(): void;
};

export function makeSignInHandoff(freshMs: number = HANDOFF_FRESH_MS): SignInHandoff {
  let left: { fields: SignInFields; atMs: number } | null = null;
  // The hand keeps its own copy: nothing the caller holds on to is the
  // hand's business.
  const own = (fields: SignInFields): SignInFields => ({
    userName: fields.userName,
    password: fields.password,
    ...(fields.intent === "signup" ? { intent: "signup" as const } : {}),
    ...(fields.inviteCode ? { inviteCode: fields.inviteCode } : {}),
  });
  return {
    leave(fields, atMs) {
      left = { fields: own(fields), atMs };
    },
    take(atMs) {
      const held = left;
      left = null;
      if (!held) return { kind: "none" };
      const age = atMs - held.atMs;
      // A clock that went backwards says nothing about the hand's age.
      if (age < 0 || age > freshMs) return { kind: "stale" };
      return { kind: "taken", fields: held.fields };
    },
    clear() {
      left = null;
    },
  };
}

const HAND = Symbol.for("deeparzak.signin.handoff");
type WithHand = { [HAND]?: SignInHandoff };
const owner: WithHand = globalThis as unknown as WithHand;

/** The one hand in this document. */
export const signInHandoff: SignInHandoff = (owner[HAND] ??= makeSignInHandoff());
