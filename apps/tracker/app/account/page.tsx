"use client";

// /account — the signed-in dashboard: who you are, an "Add a machine" card
// (pairing code from the desktop app), your machines table with Revoke and
// Rename, your invitation codes (ADR-053: ten single-use codes each account
// owns), and a "Change password" card (ADR-053). All refreshes are
// user-triggered — no polling, no timers.

import { useEffect, useState } from "react";
import { formatInviteCode } from "@/lib/invite-code";
import { PASSWORD_RULE_TEXT } from "@/lib/password-rule-text";

/** The account password rule's check (lib/password-policy), on demand. */
const loadPasswordPolicy = () => import("@/lib/password-policy");

interface Me {
  userId: string;
  userName: string;
  displayName: string;
  createdAt: string;
}

interface Machine {
  installationId: string;
  label: string | null;
  status: "active" | "revoked";
  addedAt: string;
  approvedAt: string | null;
  lastSeenAt: string | null;
  roomSuffix: string | null;
}

/** One of the account's invitation codes (migration 0020, ADR-053). */
interface Invite {
  code: string;
  createdAt: number;
  usedAt: number | null;
  usedBy: string | null;
}

/** Online window for the machine heartbeat's last-seen touch (0009). The
 *  app's own figure since 0.22.0, and the browser session route's. */
const ONLINE_WINDOW_MS = 150_000;

/** Liveness label, computed at render/refresh only — no timers. Online iff
 *  the machine heartbeated inside the window; otherwise minute-level
 *  relative "Seen …"; null = never heartbeated under this binding. */
function seenStatus(lastSeenAt: string | null, now: number): { text: string; online: boolean } {
  if (lastSeenAt === null) return { text: "Never", online: false };
  const ageMs = now - Date.parse(lastSeenAt);
  if (ageMs < ONLINE_WINDOW_MS) return { text: "Online", online: true };
  const mins = Math.max(1, Math.floor(ageMs / 60_000));
  if (mins < 60) return { text: `Seen ${mins}m ago`, online: false };
  const hours = Math.floor(mins / 60);
  if (hours < 24) return { text: `Seen ${hours}h ago`, online: false };
  return { text: `Seen ${Math.floor(hours / 24)}d ago`, online: false };
}

function shortId(id: string): string {
  return id.length > 14 ? `${id.slice(0, 10)}…` : id;
}

/** Room label for the machine list (0013): the last 8 characters of the
 *  room id the machine reported — an id the app derives from the room word;
 *  the tracker never holds the word — or "no room". The API hands out
 *  only those 8 characters, never the full id (security review).
 */
function roomLabel(roomSuffix: string | null): string {
  return roomSuffix === null ? "no room" : `room ${roomSuffix}`;
}

export default function AccountDashboardPage() {
  const [me, setMe] = useState<Me | null>(null);
  const [machines, setMachines] = useState<Machine[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [label, setLabel] = useState("");
  const [addBusy, setAddBusy] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<{ installationId: string; value: string } | null>(null);
  const [rowBusy, setRowBusy] = useState(false);
  const [addInfo, setAddInfo] = useState<string | null>(null);
  const [signOutBusy, setSignOutBusy] = useState(false);
  // Invitation codes (ADR-053).
  const [invites, setInvites] = useState<Invite[] | null>(null);
  const [inviteError, setInviteError] = useState<string | null>(null);
  /** The code whose link was copied last — said on its own button. */
  const [copied, setCopied] = useState<string | null>(null);
  // Change password (ADR-053).
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [showNew, setShowNew] = useState(false);
  const [pwBusy, setPwBusy] = useState(false);
  const [pwError, setPwError] = useState<string | null>(null);

  async function load(): Promise<boolean> {
    const meRes = await fetch("/api/v1/account/me", { credentials: "same-origin" });
    if (meRes.status === 401) {
      window.location.assign("/account/login");
      return false;
    }
    if (!meRes.ok) {
      setLoadError(`could not load account (${meRes.status})`);
      return false;
    }
    setMe((await meRes.json()) as Me);
    const machinesRes = await fetch("/api/v1/account/machines", { credentials: "same-origin" });
    if (machinesRes.ok) {
      const body = (await machinesRes.json()) as { machines: Machine[] };
      setMachines(body.machines);
    }
    // The invitation codes: made on this first look for an account that
    // predates them (ensureAccountInvites on the server).
    try {
      const invitesRes = await fetch("/api/v1/account/invites", { credentials: "same-origin" });
      if (invitesRes.ok) {
        const body = (await invitesRes.json()) as { invites: Invite[] };
        setInvites(body.invites);
        setInviteError(null);
      } else {
        setInviteError(`could not load your invitations (${invitesRes.status})`);
      }
    } catch {
      setInviteError("could not load your invitations — network error");
    }
    return true;
  }

  /** Copy an invitation link for one code: this site with ?invite=CODE, which
   *  opens the landing's box in its create mode with the code filled in. */
  async function copyInvite(code: string) {
    try {
      await navigator.clipboard.writeText(`${window.location.origin}/?invite=${code}`);
      setCopied(code);
    } catch {
      setCopied(null);
    }
  }

  /** Change the password (ADR-053). The server verifies the current one,
   *  applies the rule, signs every computer and browser out and clears this
   *  session's cookie; the page then goes to the sign-in page, which says
   *  what happened. */
  async function changePassword(e: React.FormEvent) {
    e.preventDefault();
    setPwBusy(true);
    setPwError(null);
    try {
      try {
        const { passwordProblem } = await loadPasswordPolicy();
        const weak = passwordProblem(newPassword, me?.userName ?? "");
        if (weak) {
          setPwError(weak);
          setPwBusy(false);
          return;
        }
      } catch {
        // The server's check stands in.
      }
      const res = await fetch("/api/v1/account/password/change", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ currentPassword, newPassword }),
      });
      if (res.ok) {
        window.location.assign("/account/login?changed=1");
        return;
      }
      const body = (await res.json().catch(() => null)) as { error?: { message: string } } | null;
      setPwError(body?.error?.message ?? `change failed (${res.status})`);
    } catch {
      setPwError("network error — try again");
    }
    setPwBusy(false);
  }

  useEffect(() => {
    // One-shot initial load; every later refresh is user-triggered.
    void load();
  }, []);

  async function addMachine(e: React.FormEvent) {
    e.preventDefault();
    setAddBusy(true);
    setAddError(null);
    setAddInfo(null);
    try {
      const res = await fetch("/api/v1/account/devices/approve", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          userCode: code.trim().toUpperCase(),
          ...(label.trim() ? { label: label.trim() } : {}),
        }),
      });
      if (res.status === 202) {
        // Claim accepted — the binding waits for the device-side confirm.
        setCode("");
        setLabel("");
        setAddInfo("Claim sent — check the machine's screen and confirm there to finish adding it.");
      } else if (res.ok) {
        setCode("");
        setLabel("");
        await load();
      } else {
        const body = (await res.json().catch(() => null)) as { error?: { message: string } } | null;
        setAddError(body?.error?.message ?? `approval failed (${res.status})`);
      }
    } catch {
      setAddError("network error — try again");
    }
    setAddBusy(false);
  }

  async function signOutEverywhere() {
    setSignOutBusy(true);
    try {
      await fetch("/api/v1/account/sessions/revoke-all", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
      }).catch(() => null);
    } finally {
      window.location.assign("/account/login");
    }
  }

  async function revoke(installationId: string) {
    setRowBusy(true);
    try {
      const res = await fetch(`/api/v1/account/machines/${encodeURIComponent(installationId)}/revoke`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
      });
      if (res.ok) await load();
      else setAddError(`revoke failed (${res.status})`);
    } catch {
      setAddError("network error — try again");
    }
    setRowBusy(false);
  }

  async function rename(installationId: string) {
    if (!renaming || renaming.installationId !== installationId) return;
    const next = renaming.value.trim();
    if (next.length === 0) {
      setRenaming(null);
      return;
    }
    setRowBusy(true);
    try {
      const res = await fetch(`/api/v1/account/machines/${encodeURIComponent(installationId)}/label`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ label: next }),
      });
      if (res.ok) {
        setRenaming(null);
        await load();
      } else {
        setAddError(`rename failed (${res.status})`);
      }
    } catch {
      setAddError("network error — try again");
    }
    setRowBusy(false);
  }

  async function logout() {
    await fetch("/api/v1/account/logout", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
    }).catch(() => null);
    window.location.assign("/account/login");
  }

  return (
    <main className="acct-shell">
      <div className="acct-card" style={{ width: "min(94vw, 880px)", margin: "1.5rem 0" }}>
        <div style={{ display: "flex", alignItems: "baseline", gap: "0.8rem", flexWrap: "wrap" }}>
          <a href="/" style={{ color: "var(--accent)", fontSize: "0.8rem", textDecoration: "none" }}>← remote.deepflux.space</a>
          <span style={{ flex: 1 }} />
          <button
            type="button"
            className="btn ghost"
            disabled={signOutBusy}
            onClick={() => void signOutEverywhere()}
            style={{ fontSize: "0.78rem" }}
            title="Sign out of every browser and device session, including this one"
          >
            {signOutBusy ? "signing out…" : "Sign out everywhere"}
          </button>
          <button type="button" className="btn ghost" onClick={logout} style={{ fontSize: "0.78rem" }}>
            Log out
          </button>
        </div>

        <h1 className="acct-title" style={{ margin: "0.9rem 0 0.2rem" }}>Your machines</h1>
        {loadError && <p role="alert" style={{ color: "#E07A7A", fontSize: "0.85rem" }}>{loadError}</p>}
        {me && (
          <p style={{ color: "var(--text-2)", fontSize: "0.9rem", margin: "0 0 1.2rem" }}>
            {me.displayName} <span style={{ color: "var(--text-3)" }}>· {me.userName}</span>
          </p>
        )}

        <form onSubmit={addMachine} className="acct-card" style={{ background: "var(--bg)", marginBottom: "1.2rem", padding: "1rem 1.1rem" }}>
          <h2 style={{ margin: "0 0 0.5rem" }}>Add a machine</h2>
          <p style={{ color: "var(--text-2)", fontSize: "0.8rem", margin: "0 0 0.8rem", lineHeight: 1.6 }}>
            Start hosting in the desktop app, then type the 8-character pairing code it shows here — the machine asks you to confirm the claim on its screen, and joins this account once you accept there.
          </p>
          <div style={{ display: "flex", gap: "0.6rem", flexWrap: "wrap" }}>
            <input
              className="acct-input"
              value={code}
              onChange={(e) => setCode(e.target.value.toUpperCase())}
              placeholder="AB2CDEFG"
              autoComplete="off"
              required
              maxLength={8}
              style={{ width: "10rem", letterSpacing: "0.2em", fontFamily: "var(--mono)" }}
            />
            <input
              className="acct-input"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              placeholder="Label (optional)"
              maxLength={64}
              style={{ flex: 1, minWidth: "12rem" }}
            />
            <button type="submit" className="btn" disabled={addBusy} style={{ border: 0, cursor: addBusy ? "default" : "pointer", opacity: addBusy ? 0.6 : 1 }}>
              {addBusy ? "approving…" : "Add machine"}
            </button>
          </div>
          {addError && <p role="alert" style={{ margin: "0.7rem 0 0", fontSize: "0.82rem", color: "#E07A7A" }}>{addError}</p>}
          {addInfo && <p role="status" style={{ margin: "0.7rem 0 0", fontSize: "0.82rem", color: "var(--ok, #7AC97A)" }}>{addInfo}</p>}
        </form>

        <div className="tblcard">
          <table>
            <thead>
              <tr>
                <th>Label</th>
                <th>Installation</th>
                <th>Status</th>
                <th>Seen</th>
                <th>Added</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {machines.length === 0 && (
                <tr>
                  <td colSpan={6} style={{ color: "var(--text-3)" }}>
                    No machines yet — add one with its pairing code above.
                  </td>
                </tr>
              )}
              {machines.map((m) => {
                const seen = seenStatus(m.lastSeenAt, Date.now());
                return (
                <tr key={m.installationId}>
                  <td>
                    {renaming?.installationId === m.installationId ? (
                      <span
                        role="group"
                        onKeyDown={(e) => {
                          if (e.key === "Enter") void rename(m.installationId);
                          if (e.key === "Escape") setRenaming(null);
                        }}
                      >
                        <input
                          className="acct-input"
                          value={renaming.value}
                          onChange={(e) => setRenaming({ installationId: m.installationId, value: e.target.value })}
                          maxLength={64}
                          autoFocus
                          style={{ width: "9rem", padding: "0.3rem 0.5rem" }}
                        />
                        <button type="button" className="btn" disabled={rowBusy} onClick={() => void rename(m.installationId)} style={{ marginLeft: 6, padding: "0.3rem 0.7rem", fontSize: "0.75rem", border: 0 }}>
                          save
                        </button>
                        <button type="button" className="btn ghost" onClick={() => setRenaming(null)} style={{ marginLeft: 4, padding: "0.3rem 0.7rem", fontSize: "0.75rem" }}>
                          cancel
                        </button>
                      </span>
                    ) : (
                      m.label ?? <span style={{ color: "var(--text-3)" }}>Unnamed machine</span>
                    )}{" "}
                    <span style={{ color: "var(--text-3)" }} title="The last characters of this machine's room">
                      · {roomLabel(m.roomSuffix)}
                    </span>
                  </td>
                  <td title={m.installationId}>{shortId(m.installationId)}</td>
                  <td>
                    <span className="badge" style={m.status === "revoked" ? { color: "var(--text-3)", borderColor: "var(--border)" } : undefined}>
                      {m.status}
                    </span>
                  </td>
                  <td style={{ whiteSpace: "nowrap", color: seen.online ? "var(--text)" : "var(--text-3)" }}>
                    <span
                      aria-hidden
                      style={{
                        display: "inline-block",
                        width: 8,
                        height: 8,
                        borderRadius: "999px",
                        marginRight: "0.45rem",
                        background: seen.online ? "var(--ok)" : "var(--text-3)",
                      }}
                    />
                    {seen.text}
                  </td>
                  <td>{new Date(m.addedAt).toLocaleDateString()}</td>
                  <td style={{ whiteSpace: "nowrap" }}>
                    {renaming?.installationId === m.installationId ? null : (
                      <>
                        <button
                          type="button"
                          className="btn ghost"
                          disabled={rowBusy}
                          onClick={() => setRenaming({ installationId: m.installationId, value: m.label ?? "" })}
                          style={{ padding: "0.3rem 0.7rem", fontSize: "0.75rem" }}
                        >
                          Rename
                        </button>{" "}
                        <button
                          type="button"
                          className="btn ghost"
                          disabled={rowBusy || m.status === "revoked"}
                          onClick={() => void revoke(m.installationId)}
                          style={{ padding: "0.3rem 0.7rem", fontSize: "0.75rem" }}
                        >
                          Revoke
                        </button>
                      </>
                    )}
                  </td>
                </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {(invites !== null || inviteError !== null) && (
          <div className="acct-card" style={{ background: "var(--bg)", marginTop: "1.2rem", padding: "1rem 1.1rem" }}>
            <h2 style={{ margin: "0 0 0.5rem" }}>Invite people</h2>
            <p style={{ color: "var(--text-2)", fontSize: "0.8rem", margin: "0 0 0.8rem", lineHeight: 1.6 }}>
              Every account has ten invites, one person each. Send a link to someone you want on Deeparzak — it opens the
              create-account box with the code filled in. After the first ten accounts, nobody can create one without a code.
            </p>
            {invites && (
              <ul style={{ listStyle: "none", padding: 0, margin: 0, display: "grid", gap: "0.45rem" }}>
                {invites.map((inv) => (
                  <li key={inv.code} style={{ display: "flex", alignItems: "center", gap: "0.7rem", flexWrap: "wrap", fontSize: "0.9rem" }}>
                    <span style={{ fontFamily: "var(--mono)", letterSpacing: "0.08em", color: inv.usedAt !== null ? "var(--text-3)" : "var(--text)" }}>
                      {formatInviteCode(inv.code)}
                    </span>
                    {inv.usedAt !== null ? (
                      <span style={{ color: "var(--text-3)", fontSize: "0.78rem" }}>used{inv.usedBy ? ` by ${inv.usedBy}` : ""}</span>
                    ) : (
                      <button
                        type="button"
                        className="btn ghost"
                        onClick={() => void copyInvite(inv.code)}
                        style={{ padding: "0.2rem 0.6rem", fontSize: "0.72rem" }}
                      >
                        {copied === inv.code ? "link copied" : "Copy invite link"}
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )}
            {inviteError && <p role="alert" style={{ margin: "0.7rem 0 0", fontSize: "0.82rem", color: "#E07A7A" }}>{inviteError}</p>}
          </div>
        )}

        <form onSubmit={changePassword} className="acct-card" style={{ background: "var(--bg)", marginTop: "1.2rem", padding: "1rem 1.1rem" }}>
          <h2 style={{ margin: "0 0 0.5rem" }}>Change password</h2>
          <p style={{ color: "var(--text-2)", fontSize: "0.8rem", margin: "0 0 0.8rem", lineHeight: 1.6 }}>
            Changing your password signs out every computer, browser tab and this website. Your account&apos;s room is
            re-keyed too: the Only Humans Chat starts fresh, and each computer joins again when you sign in with the new
            password.
          </p>
          <div style={{ display: "grid", gap: "0.7rem", maxWidth: "26rem" }}>
            <label className="acct-label" style={{ marginBottom: 0 }}>
              CURRENT PASSWORD
              <input
                className="acct-input"
                type={showNew ? "text" : "password"}
                autoComplete="current-password"
                value={currentPassword}
                onChange={(e) => setCurrentPassword(e.target.value)}
                required
                maxLength={256}
              />
            </label>
            <label className="acct-label" style={{ marginBottom: 0 }}>
              NEW PASSWORD
              <input
                className="acct-input"
                type={showNew ? "text" : "password"}
                autoComplete="new-password"
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                required
                maxLength={256}
              />
              <span style={{ display: "block", marginTop: 6, letterSpacing: "normal", textTransform: "none", fontWeight: 400, fontSize: "0.78rem", lineHeight: 1.5 }}>
                {PASSWORD_RULE_TEXT}
              </span>
            </label>
            <label style={{ display: "inline-flex", alignItems: "center", gap: "0.45rem", fontSize: "0.8rem", color: "var(--text-2)", cursor: "pointer" }}>
              <input type="checkbox" checked={showNew} onChange={(e) => setShowNew(e.target.checked)} />
              Show passwords
            </label>
            <div>
              <button type="submit" className="btn" disabled={pwBusy} style={{ border: 0, cursor: pwBusy ? "default" : "pointer", opacity: pwBusy ? 0.6 : 1 }}>
                {pwBusy ? "changing…" : "Change password"}
              </button>
            </div>
          </div>
          {pwError && <p role="alert" style={{ margin: "0.7rem 0 0", fontSize: "0.82rem", color: "#E07A7A" }}>{pwError}</p>}
        </form>
      </div>
    </main>
  );
}
