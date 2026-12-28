"use client";

// The landing's sign-in box — the owner's order of 2026-12-27: "add the
// login user name and password to the landing page". Since ADR-053 (the
// owner's order of 2026-12-28: "Create new account on the website") it has
// two modes: sign in, and create an account (user name, password, and an
// invitation code if the person was given one — needed after the first open
// accounts). It collects the fields and does nothing else with them: no
// request of its own goes out from the landing (the move to /remote is the
// page's own), nothing is stored, no timer runs (tests/meta.test.ts). The
// fields are left in this document's memory (lib/browser/handoff.ts) and
// the page moves to /remote WITHOUT leaving the document — a client-side
// navigation — where the browser client signs in, or creates the account,
// derives the room's key from the password and starts. A wrong name, a
// taken name, a weak password: said there, on that form.
//
// The one thing the landing does itself in create mode is the password
// rule's check (lib/password-policy, loaded on demand: about 800 KB of
// script, only when a person chooses to create an account, never with the
// page) and its sentence, so a weak password is answered under the field.
// The server runs the same rule regardless.
//
// Why the box does not sign in itself: the room's key derives from the
// password in the page that runs the chats, so that page must hold it. A
// box that only opened the account's session would leave the person typing
// the password twice.
//
// The form is `method="dialog"`: submitted without script it does nothing
// at all — the browser closes a parent dialog if there is one, and there is
// none (the engine's own code, and two script-free pages tried in a real
// browser). A plain form would submit itself as a GET and put the password
// in the page's address — and so in the web server's log. The fields are
// read from the form itself, not from what React holds: a password manager
// may fill them before the page's script is up.
//
// The page this box sits on carries the browser client's own policy
// (next.config.mjs): since this box exists, the client's first moments can
// run in the LANDING's document.

import { useRouter } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import { signInHandoff } from "@/lib/browser/handoff";
import { PASSWORD_MAX_LENGTH, PASSWORD_RULE_TEXT } from "@/lib/password-rule-text";
import styles from "./landing.module.css";

type Mode = "signin" | "signup";

/** The account password rule's check (lib/password-policy), on demand. */
const loadPasswordPolicy = () => import("@/lib/password-policy");

export default function SignIn() {
  const router = useRouter();
  const [mode, setMode] = useState<Mode>("signin");
  const [userName, setUserName] = useState("");
  const [password, setPassword] = useState("");
  const [inviteCode, setInviteCode] = useState("");
  /** The reveal toggle for the password: what is typed is seen (NIST). */
  const [showPassword, setShowPassword] = useState(false);
  /** The rule's sentence (create mode only) and the refusal of a weak
   *  password, said under the fields. */
  const [rule, setRule] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  /** The fields were left and the move to /remote is on its way: said on
   *  the button, which cannot be pressed again for the same hand. */
  const [moving, setMoving] = useState(false);

  // A move that fell back to a whole new document may leave this one in the
  // browser's back-forward cache, frozen with whatever its memory held: the
  // hand goes with the document, whatever it was to be taken for.
  useEffect(() => {
    const forget = (): void => signInHandoff.clear();
    window.addEventListener("pagehide", forget);
    return () => window.removeEventListener("pagehide", forget);
  }, []);

  // A link here can open the box in its create mode: ?invite=CODE (an
  // invitation link; the code is filled in) or ?create=1.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const invite = (params.get("invite") ?? "").trim();
    if (params.get("create") !== "1" && invite.length === 0) return;
    setMode("signup");
    if (invite.length > 0) setInviteCode(invite.slice(0, 64));
    void loadPasswordPolicy().then(
      (policy) => setRule(policy.PASSWORD_RULE_TEXT),
      () => setRule(null),
    );
  }, []);

  function switchMode() {
    const next: Mode = mode === "signin" ? "signup" : "signin";
    setMode(next);
    setProblem(null);
    if (next === "signup") {
      void loadPasswordPolicy().then(
        (policy) => setRule(policy.PASSWORD_RULE_TEXT),
        () => setRule(null),
      );
    }
  }

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const typed = (name: string): string => form.querySelector<HTMLInputElement>(`input[name="${name}"]`)?.value ?? "";
    const name = typed("username").trim();
    const secret = typed("password");
    const invite = typed("inviteCode").trim();
    if (!name || !secret) return;
    if (mode === "signup") {
      // The rule before anything is left for /remote — the server's own
      // check, with its own sentence. If the module cannot be loaded (a
      // page left open across a deploy), the hand goes out all the same and
      // the server answers.
      try {
        const { passwordProblem } = await loadPasswordPolicy();
        const weak = passwordProblem(secret, name);
        if (weak) {
          setProblem(weak);
          return;
        }
      } catch {
        // The server's check stands in.
      }
    }
    signInHandoff.leave(
      mode === "signup"
        ? { userName: name, password: secret, intent: "signup" as const, ...(invite ? { inviteCode: invite } : {}) }
        : { userName: name, password: secret },
      Date.now(),
    );
    // The box's own words go with the hand: from here on the page shows
    // nothing of them, whichever way the move goes.
    form.reset();
    setUserName("");
    setPassword("");
    setInviteCode("");
    setShowPassword(false);
    setProblem(null);
    setMoving(true);
    try {
      router.push("/remote");
    } catch {
      signInHandoff.clear();
      setMoving(false);
    }
  }

  return (
    <form method="dialog" className={styles.signIn} onSubmit={submit} aria-labelledby={styles.signInLead}>
      <p className={styles.signInLead} id={styles.signInLead}>
        {mode === "signup" ? "Create an account" : "Sign in to your account"}
      </p>
      <div className={styles.signInRow}>
        <label className={styles.signInField}>
          <span className={styles.signInLabel}>User name</span>
          <input
            className={styles.signInInput}
            name="username"
            autoComplete="username"
            value={userName}
            onChange={(e) => setUserName(e.target.value)}
            required
            maxLength={32}
            spellCheck={false}
            autoCapitalize="none"
          />
        </label>
        <label className={styles.signInField}>
          <span className={styles.signInLabel}>Password</span>
          <span className={styles.signInSecret}>
            <input
              className={styles.signInInput + " " + styles.signInSecretInput}
              type={showPassword ? "text" : "password"}
              name="password"
              autoComplete={mode === "signup" ? "new-password" : "current-password"}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              maxLength={PASSWORD_MAX_LENGTH * 2}
            />
            <button
              type="button"
              className={styles.signInReveal}
              onClick={() => setShowPassword((shown) => !shown)}
              aria-pressed={showPassword}
              aria-label={showPassword ? "Hide password" : "Show password"}
            >
              {showPassword ? "Hide" : "Show"}
            </button>
          </span>
        </label>
        {mode === "signup" && (
          <label className={styles.signInField + " " + styles.signInInvite}>
            <span className={styles.signInLabel}>
              Invite code <span className={styles.signInOptional}>(if you have one)</span>
            </span>
            <input
              className={styles.signInInput}
              name="inviteCode"
              autoComplete="off"
              value={inviteCode}
              onChange={(e) => setInviteCode(e.target.value)}
              maxLength={64}
              spellCheck={false}
              autoCapitalize="characters"
            />
          </label>
        )}
        <button type="submit" className={styles.signInButton} disabled={moving}>
          {moving ? "working…" : mode === "signup" ? "Create account" : "Sign in"}
        </button>
      </div>
      {mode === "signup" && rule && !problem && <p className={styles.signInRule}>{rule}</p>}
      {problem && (
        <p role="alert" className={styles.signInProblem}>
          {problem}
        </p>
      )}
      <noscript>
        <p className={styles.signInNote}>Signing in here needs this browser&apos;s scripting turned on.</p>
      </noscript>
      <p className={styles.signInNote}>
        {mode === "signup" ? (
          <>
            Already have an account?{" "}
            <button type="button" className={styles.signInSwitch} onClick={switchMode}>
              Sign in
            </button>
            . The chats need a computer of your account online.
          </>
        ) : (
          <>
            New to Deeparzak?{" "}
            <button type="button" className={styles.signInSwitch} onClick={switchMode}>
              Create an account
            </button>
            . The chats need a computer of your account online.
          </>
        )}
      </p>
    </form>
  );
}
