"use client";

// The landing's sign-in box — the owner's order of 2026-12-27: "add the
// login user name and password to the landing page". It collects the two
// fields and does nothing else with them: no request of its own goes out
// from the landing (the move to /remote is the page's own), nothing is
// stored, no timer runs (tests/meta.test.ts). The fields are left in this
// document's memory (lib/browser/handoff.ts) and the page moves to /remote
// WITHOUT leaving the document — a client-side navigation — where the
// browser client signs in, derives the room's key from the password and
// starts, exactly as from its own form. A wrong name or a wrong password is
// said there, on that form.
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
import styles from "./landing.module.css";

export default function SignIn() {
  const router = useRouter();
  const [userName, setUserName] = useState("");
  const [password, setPassword] = useState("");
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

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const typed = (name: string): string => form.querySelector<HTMLInputElement>(`input[name="${name}"]`)?.value ?? "";
    const name = typed("username").trim();
    const secret = typed("password");
    if (!name || !secret) return;
    signInHandoff.leave({ userName: name, password: secret }, Date.now());
    // The box's own words go with the hand: from here on the page shows
    // nothing of them, whichever way the move goes.
    form.reset();
    setUserName("");
    setPassword("");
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
        Use it from this browser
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
          <input
            className={styles.signInInput}
            type="password"
            name="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
            maxLength={256}
          />
        </label>
        <button type="submit" className={styles.signInButton} disabled={moving}>
          {moving ? "working…" : "Sign in"}
        </button>
      </div>
      <noscript>
        <p className={styles.signInNote}>Signing in here needs this browser&apos;s scripting turned on.</p>
      </noscript>
      <p className={styles.signInNote}>
        Your machines are listed and your chats open in this browser, with
        nothing to install. The chats need a computer of your account online.
      </p>
    </form>
  );
}
