// The landing's sign-in box (app/sign-in.tsx) hands the two fields to the
// browser client (/remote) through this document's memory
// (lib/browser/handoff.ts), because /remote is the page that must hold the
// password: it derives the room's key from it. The hand itself is tested
// here as behaviour. The box and the page are drawn by no test (Next
// compiles their TSX itself), so what matters most about them is read off
// their source, as the landing's own tests read theirs: the landing keeps
// nothing of a password and sends no request of its own, a form without
// script cannot turn one into an address, and /remote signs in by one path
// only.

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

describe("the hand from the landing's box to /remote", () => {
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

describe("the landing's sign-in box — read off its source (app/sign-in.tsx)", () => {
  const box = read("../app/sign-in.tsx");

  it("is browser code: it collects in the browser and moves the page", () => {
    expect(opensAsBrowserCode(box)).toBe(true);
  });

  it("sends no request of its own: nothing is asked of the site from the landing", () => {
    // (The move to /remote is the page's own: it fetches that page, as any
    // link on this site would.)
    expect(box).not.toMatch(/\bfetch\s*\(/);
    expect(box).not.toMatch(/\bXMLHttpRequest\b/);
    expect(box).not.toMatch(/\bsendBeacon\s*\(/);
    expect(box).not.toMatch(/\bWebSocket\b/);
    expect(box).not.toMatch(/action=/);
  });

  it("keeps nothing: no storage, no cookie, no address", () => {
    expect(box).not.toMatch(/\blocalStorage\b|\bsessionStorage\b|\bindexedDB\b/);
    expect(box).not.toMatch(/\bdocument\.cookie\b/);
    expect(box).not.toMatch(/location\.(?:hash|search|href)\s*=/);
    expect(box).not.toMatch(/\?password=/);
  });

  it("runs no timer — nothing of it waits to tidy up after itself", () => {
    expect(box).not.toMatch(/\b(?:setTimeout|setInterval|setImmediate)\b/);
  });

  it("is a form that does nothing without script, so a password can never become an address", () => {
    // method="dialog": submitted with scripting off, it neither navigates
    // nor queries — the browser closes a parent dialog if there is one, and
    // there is none. A plain form would send its fields as a GET, into the
    // page's address and the web server's log. (Tried in a real browser on
    // two script-free pages, 2026-12-27.)
    expect(box).toContain('<form method="dialog"');
    expect(box).not.toMatch(/<form(?![^>]*method="dialog")[^>]*>/);
    expect(box).toMatch(/onSubmit=\{submit\}/);
    expect(box).toContain("e.preventDefault();");
  });

  it("leaves the fields in the document's memory, then moves to /remote inside the document", () => {
    // Sign in leaves the two fields; create mode (ADR-053) adds the intent
    // and, when given, the invitation code — the same hand, one call.
    expect(box).toContain(
      "{ userName: name, password: secret, intent: \"signup\" as const, ...(invite ? { inviteCode: invite } : {}) }",
    );
    const leaves = box.indexOf("signInHandoff.leave(");
    const moves = box.indexOf('router.push("/remote");');
    expect(leaves).toBeGreaterThan(-1);
    expect(moves).toBeGreaterThan(leaves);
    // Not a link and not a whole new document: memory would not cross either.
    expect(box).not.toContain('href="/remote"');
    expect(box).not.toMatch(/location\.(?:assign|replace|href)\s*[=(]/);
    expect(box).not.toMatch(/window\.open\s*\(/);
  });

  it("forgets what was typed as soon as it is left, and says it is on the way", () => {
    const leaves = box.indexOf("signInHandoff.leave(");
    const emptied = box.indexOf("setPassword(\"\");");
    expect(leaves).toBeGreaterThan(-1);
    expect(emptied).toBeGreaterThan(leaves);
    expect(emptied).toBeLessThan(box.indexOf('router.push("/remote");'));
    // The form itself is emptied with it: a password manager may have filled
    // what React never saw.
    expect(box.indexOf("form.reset();")).toBeGreaterThan(leaves);
    expect(box.indexOf("form.reset();")).toBeLessThan(box.indexOf('router.push("/remote");'));
    // Not to be pressed again for the same hand: the button waits, disabled.
    expect(box).toContain('disabled={moving}');
    expect(box).toContain('{moving ? "working…" : mode === "signup" ? "Create account" : "Sign in"}');
    expect(box.indexOf("setMoving(true);")).toBeGreaterThan(leaves);
  });

  it("reads the two fields from the form itself, whatever React holds", () => {
    // Filled by a password manager before the page's script was up, or
    // restored by the browser: the submit still carries them.
    expect(box).toContain('form.querySelector<HTMLInputElement>(`input[name="${name}"]`)?.value ?? ""');
    expect(box).toContain('const name = typed("username").trim();');
    expect(box).toContain('const secret = typed("password");');
    expect(box).toContain('const invite = typed("inviteCode").trim();');
  });

  it("forgets the hand when its document goes away — a page kept in the browser's back-forward cache holds none", () => {
    const effect = box.slice(box.indexOf("useEffect(() => {"), box.indexOf("}, []);"));
    expect(effect).toContain("window.addEventListener(\"pagehide\", forget);");
    expect(effect).toContain("signInHandoff.clear()");
    expect(effect).toContain("window.removeEventListener(\"pagehide\", forget);");
    // Nothing else of the page's going and coming is listened for: the one
    // listener, and its one removal.
    expect(box.match(/\baddEventListener\(/g)).toHaveLength(1);
    expect(box.match(/\bremoveEventListener\(/g)).toHaveLength(1);
  });

  it("asks for a user name and a password, hidden until the reveal toggle, both for a password manager", () => {
    // Since ADR-053 the password is hidden by default and can be revealed
    // (NIST: offer a show-password option) — a button that is not a submit.
    expect(box).toContain('type={showPassword ? "text" : "password"}');
    expect(box).toContain('autoComplete={mode === "signup" ? "new-password" : "current-password"}');
    expect(box).toContain('autoComplete="username"');
    expect(box).toContain('name="password"');
    expect(box).toContain('name="username"');
    expect(box).toContain('aria-pressed={showPassword}');
    expect(box).not.toMatch(/type="text"[^>]*name="password"/);
    // The same bounds as /remote's own form, the widest the rule accepts.
    expect(box).toContain("maxLength={32}");
    expect(box).toContain("maxLength={PASSWORD_MAX_LENGTH * 2}");
  });

  it("in create mode it loads the rule on demand and refuses a weak password under the field; sign-in checks nothing", () => {
    expect(box).toContain('const loadPasswordPolicy = () => import("@/lib/password-policy");');
    expect(box).toContain("if (mode === \"signup\") {");
    expect(box).toContain("const weak = passwordProblem(secret, name);");
    expect(box).toContain("if (weak) {");
    // A weak password is said under the field and is not left for /remote.
    const weakAt = box.indexOf("if (weak) {");
    expect(box.indexOf("setProblem(weak);", weakAt)).toBeGreaterThan(weakAt);
    expect(box.indexOf("setProblem(weak);", weakAt)).toBeLessThan(box.indexOf("signInHandoff.leave("));
    // Only the two fields are required here; the password's other bounds are
    // the estimator's, not a hand-made length check. (The invitation code's
    // `invite.length > 0` is a filled-or-not test, not a password bound.)
    expect(box).toContain("if (!name || !secret) return;");
    expect(box).not.toMatch(/secret\.length\s*[<>]=?\s*\d/);
    expect(box).not.toMatch(/password\.length\s*[<>]=?\s*\d/);
  });

  it("has the create-account mode of ADR-053: a mode switch, the invitation field in create mode only, a link-opened mode", () => {
    expect(box).toContain('{mode === "signup" ? "Create an account" : "Sign in to your account"}');
    expect(box).toContain("function switchMode()");
    expect(box).toContain("Create an account");
    // The invitation code: an input named inviteCode, in create mode only,
    // handed only when one was typed.
    expect(box).toContain('name="inviteCode"');
    expect(box).toContain("{mode === \"signup\" && (");
    expect(box).toContain("(invite ? { inviteCode: invite } : {})");
    // ?invite=CODE or ?create=1 opens the box in create mode (read, not written).
    expect(box).toContain('params.get("invite")');
    expect(box).toContain('params.get("create") !== "1"');
    // The rule's sentence is shown in create mode only.
    expect(box).toContain("{mode === \"signup\" && rule && !problem && <p className={styles.signInRule}>{rule}</p>}");
  });

  it("says what it needs when the browser runs no script at all", () => {
    expect(box).toMatch(/<noscript>[\s\S]*scripting turned on[\s\S]*<\/noscript>/);
  });
});

describe("/remote takes the hand — read off its source (app/remote/page.tsx)", () => {
  const page = read("../app/remote/page.tsx");
  const handEffect = page.slice(page.indexOf("// The landing's sign-in box left two fields for this page"));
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
    const signUpWith = page.slice(page.indexOf("async function signUpWith("), page.indexOf("// The landing's sign-in box left two fields for this page"));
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
