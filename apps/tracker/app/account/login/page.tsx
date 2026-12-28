"use client";

// /account/login — website-account sign-in / sign-up form. Posts to the
// /api/v1/account/* APIs with fetch(credentials: "same-origin") so the
// HttpOnly msw_session cookie set on success rides the same origin; the
// JSON error envelope {error:{code,message}} is shown inline. On success
// the browser is sent to /account (the dashboard). Sign-up states the
// account password rule under the field and runs it before anything is
// sent; sign-in says nothing about it (an older account keeps its
// password). The rule's module carries the password estimator (about
// 800 KB of script): it is loaded on demand, when an account is created —
// never with the page.

import { useEffect, useState } from "react";

type Mode = "signin" | "signup";

/** The account password rule (lib/password-policy.ts), on demand. */
const loadPasswordPolicy = () => import("@/lib/password-policy");
/** The rule's length bounds, repeated here so the page itself does not
 *  have to load the module. The input's maxLength counts UTF-16 units, as
 *  the browser does, and the rule counts characters (up to two units
 *  each): the widest string the rule may accept is twice the bound. */
const PASSWORD_MIN_LENGTH = 12;
const PASSWORD_MAX_LENGTH = 128;
const PASSWORD_MAX_UNITS = PASSWORD_MAX_LENGTH * 2;

export default function AccountLoginPage() {
  const [mode, setMode] = useState<Mode>("signin");
  const [userName, setUserName] = useState("");
  const [password, setPassword] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [inviteCode, setInviteCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** "Password changed. Sign in again." — after a change (ADR-053). */
  const [changed, setChanged] = useState(false);
  /** The rule in one sentence, once its module is in reach (sign-up only). */
  const [passwordRule, setPasswordRule] = useState<string | null>(null);

  // The address can open this page in its create mode with an invitation
  // code filled in (?mode=signup&invite=CODE or just ?invite=CODE), and it
  // can come from a password change (?changed=1).
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get("changed") === "1") setChanged(true);
    const invite = (params.get("invite") ?? "").trim();
    if (params.get("mode") === "signup" || invite.length > 0) {
      setMode("signup");
      if (invite.length > 0) setInviteCode(invite.slice(0, 64));
      void loadPasswordPolicy().then(
        (policy) => setPasswordRule(policy.PASSWORD_RULE_TEXT),
        () => setPasswordRule(null),
      );
    }
  }, []);

  /** To the other mode. Creating an account also fetches the rule's
   *  module, so the rule is under the field before the password is typed. */
  function switchMode() {
    const next = mode === "signin" ? "signup" : "signin";
    setMode(next);
    setError(null);
    if (next === "signup") {
      // If the module does not arrive the hint stays away; the submit's own
      // load then says so.
      void loadPasswordPolicy().then(
        (policy) => setPasswordRule(policy.PASSWORD_RULE_TEXT),
        () => setPasswordRule(null),
      );
    }
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      if (mode === "signup") {
        // The rule before anything is sent — the server's own check, with
        // its own sentence. If its module cannot be loaded (a page left open
        // across a deploy), the request goes out all the same: the server
        // judges the password and its sentence is shown below.
        try {
          const { passwordProblem } = await loadPasswordPolicy();
          const problem = passwordProblem(password, userName.trim());
          if (problem) {
            setError(problem);
            setBusy(false);
            return;
          }
        } catch {
          // The server's check stands in.
        }
      }
      const path = mode === "signin" ? "/api/v1/account/login" : "/api/v1/account/signup";
      const body =
        mode === "signin"
          ? { userName: userName.trim(), password }
          : {
              userName: userName.trim(),
              password,
              displayName: displayName.trim(),
              ...(inviteCode.trim() ? { inviteCode: inviteCode.trim() } : {}),
            };
      const res = await fetch(path, {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      if (res.ok) {
        window.location.assign("/account");
        return;
      }
      const parsed = (await res.json().catch(() => null)) as { error?: { code: string; message: string } } | null;
      const code = parsed?.error?.code;
      setError(
        code === "signup_closed"
          ? "Account creation is currently closed by the operator. Try signing in instead."
          : (parsed?.error?.message ?? `request failed (${res.status})`),
      );
    } catch {
      setError("network error — try again");
    }
    setBusy(false);
  }

  return (
    <main className="acct-shell">
      <form onSubmit={submit} className="acct-card" style={{ width: "min(92vw, 460px)" }}>
        <a href="/" style={{ color: "var(--accent)", fontSize: "0.8rem", textDecoration: "none" }}>← remote.deepflux.space</a>
        <h1 className="acct-title" style={{ margin: "0.9rem 0 0.4rem" }}>
          {mode === "signin" ? "Sign in" : "Create account"}
        </h1>
        <p style={{ color: "var(--text-2)", fontSize: "0.85rem", lineHeight: 1.6, margin: "0 0 1.1rem" }}>
          {mode === "signin"
            ? "Manage the machines you enrolled from the desktop app."
            : "An account groups your installations so the site can show “your machines”."}
        </p>
        {changed && mode === "signin" && (
          <p role="status" style={{ margin: "0 0 1rem", fontSize: "0.85rem", lineHeight: 1.6, color: "var(--ok, #7AC97A)" }}>
            Password changed. Sign in again with your new password — and on every computer you use.
          </p>
        )}

        {mode === "signup" && (
          <label className="acct-label">
            DISPLAY NAME
            <input
              className="acct-input"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              placeholder="Ada"
              autoComplete="name"
              required
              maxLength={64}
            />
          </label>
        )}

        <label className="acct-label">
          USER NAME
          <input
            className="acct-input"
            type="text"
            value={userName}
            onChange={(e) => setUserName(e.target.value)}
            placeholder="alice"
            autoComplete="username"
            required
            maxLength={32}
          />
        </label>

        <label className="acct-label" style={{ marginBottom: 14 }}>
          PASSWORD
          <input
            className="acct-input"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder={mode === "signup" ? `at least ${PASSWORD_MIN_LENGTH} characters` : ""}
            autoComplete={mode === "signin" ? "current-password" : "new-password"}
            required
            minLength={mode === "signup" ? PASSWORD_MIN_LENGTH : undefined}
            maxLength={PASSWORD_MAX_UNITS}
          />
          {mode === "signup" && passwordRule && (
            <span style={{ display: "block", marginTop: 6, letterSpacing: "normal", fontSize: "0.78rem", lineHeight: 1.5 }}>
              {passwordRule}
            </span>
          )}
        </label>

        {mode === "signup" && (
          <label className="acct-label">
            INVITE CODE <span style={{ letterSpacing: "normal", textTransform: "none", fontWeight: 400 }}>(if you were given one)</span>
            <input
              className="acct-input"
              value={inviteCode}
              onChange={(e) => setInviteCode(e.target.value)}
              placeholder="ABCDE-FGHJK"
              autoComplete="off"
              spellCheck={false}
              maxLength={64}
              style={{ letterSpacing: "0.12em", fontFamily: "var(--mono)" }}
            />
          </label>
        )}

        <button type="submit" className="btn" disabled={busy} style={{ width: "100%", border: 0, cursor: busy ? "default" : "pointer", opacity: busy ? 0.6 : 1 }}>
          {busy ? "working…" : mode === "signin" ? "sign in" : "create account"}
        </button>

        {error && (
          <p role="alert" style={{ margin: "14px 0 0", fontSize: "0.82rem", color: "#E07A7A" }}>
            {error}
          </p>
        )}

        <p style={{ margin: "1rem 0 0", fontSize: "0.82rem", color: "var(--text-3)" }}>
          {mode === "signin" ? "No account yet? " : "Already have an account? "}
          <button
            type="button"
            className="btn ghost"
            style={{ padding: "0.25rem 0.7rem", fontSize: "0.78rem" }}
            onClick={switchMode}
          >
            {mode === "signin" ? "Create one" : "Sign in"}
          </button>
        </p>
      </form>
    </main>
  );
}
