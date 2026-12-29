// The hand that carries two fields to the browser client (/remote) through
// this document's memory (lib/browser/handoff.ts), because /remote is the
// page that must hold the password: it derives the room's key from it. The
// hand itself is tested here as behaviour; the account page's box that
// leaves it is pinned elsewhere, and since ADR-054 (2026-12-30) the landing
// has no box at all — its "Online Sign-In" is a plain link to /remote, so
// the landing keeps nothing of a password and sends no request of its own,
// and /remote signs in by one path only.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { HANDOFF_FRESH_MS, makeSignInHandoff, signInHandoff, type SignInFields } from "@/lib/browser/handoff";

const T = Date.UTC(2026, 11, 27, 12, 0, 0);
const read = (relative: string): string => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");
const opensAsBrowserCode = (source: string): boolean =>
  /^\s*(?:\/\/[^\n]*\n|\/\*[\s\S]*?\*\/\s*)*["']use client["']/.test(source);
const THE_HAND = { userName: "fleetowner", password: "a password with spaces and — dashes" };
const taken = (fields: SignInFields) => ({ kind: "taken", fields });

describe("the hand to /remote, from whichever page leaves it", () => {
  it("what was left is taken back, whole", () => {
    const hand = makeSignInHandoff();
    hand.leave(THE_HAND, T);
    expect(hand.take(T + 1_000)).toEqual(taken(THE_HAND));
  });

  it("once: a second take finds nothing, however soon", () => {
    const hand = makeSignInHandoff();
    hand.leave(THE_HAND, T);
    expect(hand.take(T)).toEqual(taken(THE_HAND));
    expect(hand.take(T)).toEqual({ kind: "none" });
    expect(hand.take(T + 1)).toEqual({ kind: "none" });
  });

  it("only while fresh: a hand older than HANDOFF_FRESH_MS is refused — and said to be, so a page can tell it from nothing", () => {
    const hand = makeSignInHandoff();
    hand.leave(THE_HAND, T);
    expect(hand.take(T + HANDOFF_FRESH_MS)).toEqual(taken(THE_HAND));
    hand.leave(THE_HAND, T);
    expect(hand.take(T + HANDOFF_FRESH_MS + 1)).toEqual({ kind: "stale" });
    // Gone, not waiting for a clock that comes back: the same take, again.
    expect(hand.take(T + 1)).toEqual({ kind: "none" });
  });

  it("a clock that went backwards says nothing about the hand's age: refused, and gone", () => {
    const hand = makeSignInHandoff();
    hand.leave(THE_HAND, T);
    expect(hand.take(T - 1)).toEqual({ kind: "stale" });
    expect(hand.take(T + 1)).toEqual({ kind: "none" });
  });

  it("a refused hand gives no field back: not even the name travels from a hand too old", () => {
    const hand = makeSignInHandoff();
    hand.leave(THE_HAND, T);
    const answer = hand.take(T + HANDOFF_FRESH_MS + 1);
    expect(answer).toEqual({ kind: "stale" });
    expect(JSON.stringify(answer)).not.toContain("fleetowner");
  });

  it("leaving again replaces what was left: the first password is not kept", () => {
    const hand = makeSignInHandoff();
    hand.leave({ userName: "fleetowner", password: "the first" }, T);
    hand.leave({ userName: "fleetowner", password: "the second" }, T + 1);
    expect(hand.take(T + 2)).toEqual(taken({ userName: "fleetowner", password: "the second" }));
  });

  it("clear() forgets, and the fields are the hand's own copy", () => {
    const hand = makeSignInHandoff();
    const fields = { userName: "fleetowner", password: "one" };
    hand.leave(fields, T);
    fields.password = "changed after leaving";
    expect(hand.take(T)).toEqual(taken({ userName: "fleetowner", password: "one" }));
    hand.leave(fields, T);
    hand.clear();
    expect(hand.take(T)).toEqual({ kind: "none" });
  });

  it("nothing left, nothing taken", () => {
    expect(makeSignInHandoff().take(T)).toEqual({ kind: "none" });
  });

  it("carries a create-account hand too (ADR-053): the intent and the invitation code go as they were left, copied", () => {
    const hand = makeSignInHandoff();
    const fields: SignInFields = { userName: "newcomer", password: "a long new password", intent: "signup", inviteCode: "ABCDE-FGHJK" };
    hand.leave(fields, T);
    fields.inviteCode = "CHANGED-AFTER";
    expect(hand.take(T + 1)).toEqual(taken({ userName: "newcomer", password: "a long new password", intent: "signup", inviteCode: "ABCDE-FGHJK" }));
    // A plain sign-in hand has no intent and no code — nothing empty is added.
    hand.leave({ userName: "fleetowner", password: "the usual" }, T);
    expect(hand.take(T + 1)).toEqual(taken({ userName: "fleetowner", password: "the usual" }));
  });

  it("one hand per document, whoever bundles where: a second copy of the module sees what the first left", async () => {
    // The two pages are two bundles, and a bundler may copy this small
    // module into each: the hand lives under a symbol of the global
    // registry, so every copy shares one.
    const key = Symbol.for("deeparzak.signin.handoff");
    vi.resetModules();
    const again = await import("@/lib/browser/handoff");
    expect(again.signInHandoff).toBe(signInHandoff);
    signInHandoff.leave(THE_HAND, T);
    expect(again.signInHandoff.take(T)).toEqual(taken(THE_HAND));
    const owner = globalThis as unknown as Record<symbol, unknown>;
    expect(owner[key]).toBe(signInHandoff);
    // And a hand made by hand is nobody's but its own.
    expect(makeSignInHandoff()).not.toBe(owner[key]);
  });

  it("the hand keeps a password for half a minute at most, by a number a test can read", () => {
    expect(HANDOFF_FRESH_MS).toBe(30_000);
  });
});

describe("the landing's way in — read off its source (app/page.tsx)", () => {
  const page = read("../app/page.tsx");

  it("is a plain link: Online Sign-In moves the page to /remote, as any link does", () => {
    expect(page).toContain('<a className={styles.minimalGhost} href="/remote">');
    expect(page).toContain("Online Sign-In");
    // A fresh /remote document, not a same-document move: the hand's
    // memory is no longer the landing's concern (ADR-054).
    expect(page).not.toContain("signInHandoff");
  });

  it("sends no request of its own: nothing is asked of the site from the landing", () => {
    expect(page).not.toMatch(/\bfetch\s*\(/);
    expect(page).not.toMatch(/\bXMLHttpRequest\b/);
    expect(page).not.toMatch(/\bsendBeacon\s*\(/);
    expect(page).not.toMatch(/\bWebSocket\b/);
    expect(page).not.toMatch(/action=/);
    // No form at all: nothing of it could ever become an address.
    expect(page).not.toMatch(/<form\b/);
  });

  it("keeps nothing and runs no timer: no storage, no cookie, no waiting", () => {
    expect(page).not.toMatch(/\blocalStorage\b|\bsessionStorage\b|\bindexedDB\b/);
    expect(page).not.toMatch(/\bdocument\.cookie\b/);
    expect(page).not.toMatch(/\b(?:setTimeout|setInterval|setImmediate)\b/);
    expect(page).not.toMatch(/\?password=/);
  });
});

describe("/remote takes the hand — read off its source (app/remote/page.tsx)", () => {
  const page = read("../app/remote/page.tsx");
  const handEffect = page.slice(page.indexOf("// A sign-in box on another page of the site left two fields for this"));
  const handBody = handEffect.slice(0, handEffect.indexOf("}, [stage.kind]);"));

  it("the page is still browser code, and takes the hand from the document's memory", () => {
    expect(opensAsBrowserCode(page)).toBe(true);
    expect(page).toContain('import { signInHandoff } from "@/lib/browser/handoff";');
    expect(page).toContain("signInHandoff.take(Date.now())");
  });

  it("takes it only at its sign-in stage AND with the identity's lock held: a hand is never consumed with no sign-in to follow", () => {
    expect(handBody.indexOf('if (stage.kind !== "signin" || !hold.current) return;')).toBeGreaterThan(-1);
    expect(handBody.indexOf('if (stage.kind !== "signin" || !hold.current) return;')).toBeLessThan(handBody.indexOf("signInHandoff.take("));
    // The lock is set before the page is told to show its form, so that
    // condition holds by the time the stage is "signin".
    const lockEffect = page.slice(page.indexOf("const take = async (): Promise<void> => {"), page.indexOf("void take();"));
    expect(lockEffect.indexOf("hold.current = got;")).toBeLessThan(lockEffect.indexOf('setStage({ kind: "signin", note: null });'));
  });

  it("a hand that arrives too late is refused, and the form says so", () => {
    expect(handBody).toContain('if (handed.kind === "stale") {');
    expect(handBody).toContain("setStage({ kind: \"signin\", note: HAND_TOO_LATE });");
    expect(page).toContain('const HAND_TOO_LATE = "The sign-in did not arrive in time — type your password again.";');
    // Refused: no sign-in is tried with it.
    expect(handBody.indexOf('if (handed.kind === "stale") {')).toBeLessThan(handBody.indexOf("signInWith("));
  });

  it("signs in with what it took by the form's own path — the name into the form first, the password never into its state", () => {
    expect(handBody.indexOf("setUserName(handed.fields.userName);")).toBeGreaterThan(-1);
    expect(handBody.indexOf("setUserName(handed.fields.userName);")).toBeLessThan(
      handBody.indexOf("signInWith(handed.fields.userName, handed.fields.password)"),
    );
    expect(handBody).toContain("void signInWith(handed.fields.userName, handed.fields.password);");
    expect(page).not.toMatch(/setPassword\(\s*handed/);
    expect(page).not.toMatch(/setPassword\(\s*secret/);
  });

  it("forgets the hand at every end it does not come back from: no form is shown again that could take it", () => {
    const endHere = page.slice(page.indexOf("const endHere = (stage: Stage): void => {"), page.indexOf("};", page.indexOf("const endHere")));
    expect(endHere).toContain("signInHandoff.clear();");
    expect(endHere).toContain("setStage(stage);");
    // Every blocked or unended stage goes through it: none is set anywhere else.
    const direct = page.match(/setStage\(\{ kind: "(?:blocked|unended)"/g) ?? [];
    expect(direct).toEqual([]);
    expect(page.match(/endHere\(\{ kind: "blocked"/g)).toHaveLength(2);
    expect(page.match(/endHere\(\{ kind: "unended"/g)).toHaveLength(4); // start, sign-in, sign-up (ADR-053), end session
  });

  it("one sign-in for both doors: the form and the hand run the same function, and one request goes out", () => {
    expect(page).toMatch(/async function signIn\(e: FormEvent\): Promise<void> \{\s*e\.preventDefault\(\);\s*await signInWith\(userName\.trim\(\), password\);/);
    expect(page.match(/fetch\("\/api\/v1\/account\/login"/g)).toHaveLength(1);
    const signInWith = page.slice(page.indexOf("async function signInWith("), page.indexOf("async function signIn("));
    expect(signInWith).toContain('body: JSON.stringify({ userName: name, password: secret }),');
    expect(signInWith).toContain("await start(secret, identity);");
  });

  it("takes a create-account hand to its own call (ADR-053): signup instead of login, then the same start", () => {
    expect(handBody).toContain('if (handed.fields.intent === "signup") {');
    expect(handBody).toContain('void signUpWith(handed.fields.userName, handed.fields.password, handed.fields.inviteCode ?? "");');
    // Only signup hands take this path: an ordinary hand signs in as before.
    expect(handBody).toContain("} else {");
    expect(handBody).toContain("void signInWith(handed.fields.userName, handed.fields.password);");
    const signUpWith = page.slice(page.indexOf("async function signUpWith("), page.indexOf("// A sign-in box on another page of the site left two fields for this"));
    expect(signUpWith).toContain('fetch("/api/v1/account/signup"');
    expect(signUpWith).toContain('body: JSON.stringify({');
    expect(signUpWith).toContain("userName: name,");
    expect(signUpWith).toContain("password: secret,");
    expect(signUpWith).toContain("displayName: name,");
    expect(signUpWith).toContain("...(inviteCode.trim() ? { inviteCode: inviteCode.trim() } : {}),");
    expect(signUpWith).toContain("await start(secret, identity);");
    // The taken name gets its own sentence; anything else is the server's.
    expect(signUpWith).toContain('code === "name_taken"');
    expect(signUpWith).toContain("That user name is already taken");
    // 201 with signedIn:false (the account exists, its session could not be
    // minted): said rather than starting on a session that is not there.
    expect(signUpWith).toContain("createdBody?.signedIn === false");
    expect(page.match(/fetch\("\/api\/v1\/account\/signup"/g)).toHaveLength(1);
  });

  it("writes no inline style: the policy's style-src is 'self' (the review of 2026-12-28)", () => {
    expect(page).not.toContain("style={{");
    const css = read("../app/remote/remote.module.css");
    expect(css).toContain(".createNote");
    expect(css).toContain(".createLink");
    expect(page).toContain('className={s.createNote}');
  });
});
