"use client";

// /remote — the browser client: the account's three chats from any browser
// where the owner signs in. The counterpart of the desktop app's chat window
// with everything a browser cannot do taken out — no files, no screen, no
// Commander, nothing local — and this browser is never a row of the computer
// list. lib/browser/node.ts is the part that talks and decides what counts,
// lib/browser/start.ts the part that goes from a sign-in to a node, and
// lib/browser/draw.ts the part that says what is drawn; this page draws and
// hands the person's words on.
//
// What the page keeps in MEMORY, and for how long:
//   - the password: from the form to the room's key, then wiped — never a
//     storage, a cookie, a URL or a log;
//   - the room's keys: in the node, wiped when it closes.
// What persists is the chat identity's seed (localStorage), as the app's does
// — and, by digest (which tells nothing of a key), the room keys this browser
// retired (lib/browser/retired.ts), under the user's name: never under the
// room's id, which the password derives. A Web Lock keeps one tab on the seed
// at a time — a second tab of this browser says so and stops.
//
// The page's timers — the ONLY ones in the browser client (pinned by
// tests/meta.test.ts and tests/browser-loop.test.ts) — are the node's clock
// (app/remote/loop.ts, handed in below as a `Waiter`) and the lock's retry.
// Each is taken back when the node stops and when this unmounts.
//
// The landing's sign-in box (app/sign-in.tsx) hands this page its two
// fields through the document's memory (lib/browser/handoff.ts): they are
// taken once the form is up, and signed in with by the form's own path.
// They reach this page the way typed ones do — in memory, wiped with the
// start — and never otherwise.

import { useEffect, useReducer, useRef, useState, type FormEvent } from "react";
import { signInHandoff } from "@/lib/browser/handoff";
import { acquireChatIdentity, type ChatIdentity, type IdentityAcquisition } from "@/lib/browser/identity";
import { RemoteNode } from "@/lib/browser/node";
import { Hub, type FetchLike } from "@/lib/browser/protocol";
import { forgetRetiredByRoom, retiredIn, type RetiredStorage } from "@/lib/browser/retired";
import { begin, logoutOnSite, startSentence, type StartStep } from "@/lib/browser/start";
import { Chats, type Selection } from "./chats";
import { startLoop, type Loop, type Waiter } from "./loop";
import s from "./remote.module.css";

const LOCK_TAKEN = "This page is already open in another tab of this browser. Close that tab, then reload this one.";
const NO_LOCKS = "This browser cannot keep a chat identity to one tab here — the page needs a current browser, on an https:// address.";
/** A React development build mounts twice and lets the first hold go a moment later: asked again, this long. */
const LOCK_RETRIES = 8;
const LOCK_RETRY_MS = 250;
/** What the connecting card says while the start is at each step. */
const START_LABELS: Record<StartStep, string> = {
  session: "Reading the account…",
  key: "Deriving the room's key…",
  register: "Registering this browser…",
};
/** A start that threw. None of its own failures do (lib/browser/start.ts says
 *  each in a sentence of its own): this is the last resort, and nobody is
 *  left signed in behind it. */
const START_FAILED = "The start did not go on in this browser — sign in again.";
/** The landing's sign-in box left its two fields for this page, and they
 *  arrived too long after (lib/browser/handoff.ts): said, where an empty
 *  form would have stood for a move that did nothing. */
const HAND_TOO_LATE = "The sign-in did not arrive in time — type your password again.";
/** The site did not confirm a sign-out — a request that did not go through,
 *  or another answer. The chats are closed here either way (the node is),
 *  but the session, this browser's registration and the cookie may all
 *  still stand: said, in place of the sign-in form a failed sign-out used
 *  to hide behind. */
const SIGN_OUT_UNCONFIRMED =
  "The site did not confirm the sign-out. The chats are closed in this tab, but this browser may still be signed in to your account — check the connection, then press Sign out again.";

const fetchImpl: FetchLike = (input, init) => fetch(input, init);
const randomBytes = (length: number): Uint8Array => crypto.getRandomValues(new Uint8Array(length));
const nowMs = (): number => Date.now();
/** This browser's localStorage, where what may outlive the page is kept: the
 *  chat identity's seed, and the digests of the room keys it retired — under
 *  the user's name, never under anything the password derives. */
const browserStorage: RetiredStorage = {
  getItem: (key) => window.localStorage.getItem(key),
  setItem: (key, value) => window.localStorage.setItem(key, value),
  removeItem: (key) => window.localStorage.removeItem(key),
};
/** The page's one way to wait (app/remote/loop.ts does the rest). */
const waiter: Waiter = {
  after: (ms, later) => setTimeout(later, ms),
  cancel: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

type Stage =
  /** Taking the one tab's hold on the chat identity. */
  | { kind: "opening" }
  | { kind: "signin"; note: string | null }
  | { kind: "starting"; label: string }
  | { kind: "ready" }
  /** Nothing more can be done here — the account session is already ended —
   *  and the sentence says why. */
  | { kind: "blocked"; sentence: string }
  /** The site did not confirm a sign-out: the chats are closed, the session
   *  may not be — said, with the sign-out to press again. */
  | { kind: "unended" };

type Held = Extract<IdentityAcquisition, { ok: true }>;

export default function RemotePage() {
  const [stage, setStage] = useState<Stage>({ kind: "opening" });
  const [selection, setSelection] = useState<Selection>("room");
  const [userName, setUserName] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [, redraw] = useReducer((count: number) => count + 1, 0);
  /** The tab's hold on the chat identity: the lock, and the key in memory. */
  const hold = useRef<Held | null>(null);
  const node = useRef<RemoteNode | null>(null);
  /** The node's clock while it runs (app/remote/loop.ts). */
  const loop = useRef<Loop | null>(null);

  /** A stage this page never comes back from — blocked, or a sign-out the
   *  site did not confirm. The landing's hand, if one was left for this
   *  page (lib/browser/handoff.ts), goes with it: no form is shown again
   *  that could have taken it. */
  const endHere = (stage: Stage): void => {
    signInHandoff.clear();
    setStage(stage);
  };

  const releaseIdentity = (): void => {
    const held = hold.current;
    hold.current = null;
    held?.release();
  };

  /** The node's keys are gone with it; the site's session ends; the lock is
   *  let go; the page starts over at the sign-in. A site that did not say
   *  the session ended is not papered over with that form: the page says so,
   *  and the sign-out can be pressed again. */
  async function endSession(): Promise<void> {
    const live = node.current;
    node.current = null;
    loop.current?.stop();
    loop.current = null;
    live?.close(); // one signed Leave to the host, by beacon
    const ended = await logoutOnSite(fetchImpl);
    releaseIdentity();
    if (!ended) {
      endHere({ kind: "unended" });
      return;
    }
    window.location.assign("/remote");
  }

  // The lock first, before anything is signed in under it.
  useEffect(() => {
    let cancelled = false;
    let tries = 0;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const take = async (): Promise<void> => {
      const got = await acquireChatIdentity({ storage: browserStorage, locks: navigator.locks, randomBytes });
      if (cancelled) {
        if (got.ok) got.release();
        return;
      }
      if (got.ok) {
        hold.current = got;
        setStage({ kind: "signin", note: null });
        return;
      }
      if (got.reason === "locked" && tries < LOCK_RETRIES) {
        tries++;
        retry = setTimeout(() => void take(), LOCK_RETRY_MS);
        return;
      }
      endHere({ kind: "blocked", sentence: got.reason === "locked" ? LOCK_TAKEN : NO_LOCKS });
    };
    void take();
    return () => {
      cancelled = true;
      clearTimeout(retry);
      releaseIdentity();
    };
  }, []);

  /** Signed in: read the account, derive the room from the password,
   *  cross-check it against the account's word, register this browser under
   *  its chat key, read the account again, and start — lib/browser/start.ts.
   *  A start that does not go on wipes the key and ends the site's session. */
  async function start(password: string, identity: ChatIdentity): Promise<void> {
    setStage({ kind: "starting", label: START_LABELS.session });
    const begun = await begin({
      password,
      identity,
      fetchImpl,
      now: nowMs,
      progress: (step) => setStage({ kind: "starting", label: START_LABELS[step] }),
    });
    if (!begun.ok) {
      // The site did not confirm the sign-out behind a start that stopped:
      // said before anything else (the sign-in form would hide it).
      if (!begun.ended) {
        releaseIdentity();
        endHere({ kind: "unended" });
        return;
      }
      // Another room than this password derives: nothing more is done here.
      if (begun.problem.kind === "room") {
        releaseIdentity();
        endHere({ kind: "blocked", sentence: startSentence(begun.problem) });
        return;
      }
      setStage({ kind: "signin", note: startSentence(begun.problem) });
      return;
    }
    const live = new RemoteNode({
      now: nowMs,
      identity,
      accountRoom: begun.room,
      userName: begun.session.userName,
      hub: new Hub("", fetchImpl, nowMs),
      session: begun.transport,
      sendBeacon: (url, data) => navigator.sendBeacon(url, data),
      randomBytes,
      retired: retiredIn(browserStorage, begun.session.userName),
      emit: () => redraw(),
    });
    // A build before this one kept that list under the room's id — which the password derives: dropped.
    forgetRetiredByRoom(browserStorage, begun.room.roomHex);
    live.adoptSession(begun.session);
    node.current = live;
    setStage({ kind: "ready" });
  }

  /** The sign-in, by fields: the site's session, then the start. The form
   *  below runs it with what was typed here, and the landing's sign-in box
   *  with what it left (lib/browser/handoff.ts) — one path for both, so a
   *  wrong name or a wrong password is said the same way. */
  async function signInWith(name: string, secret: string): Promise<void> {
    const identity = hold.current?.identity;
    if (!identity) return;
    setBusy(true);
    setStage({ kind: "signin", note: null });
    try {
      const res = await fetch("/api/v1/account/login", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ userName: name, password: secret }),
      });
      if (!res.ok) {
        const parsed = (await res.json().catch(() => null)) as { error?: { message: string } } | null;
        setStage({ kind: "signin", note: parsed?.error?.message ?? `sign-in failed (${res.status})` });
        setBusy(false);
        return;
      }
      try {
        await start(secret, identity);
      } catch {
        const ended = await logoutOnSite(fetchImpl);
        if (!ended) {
          releaseIdentity();
          endHere({ kind: "unended" });
          setBusy(false);
          return;
        }
        setStage({ kind: "signin", note: START_FAILED });
      }
    } catch {
      setStage({ kind: "signin", note: "network error — try again" });
    }
    setBusy(false);
  }

  async function signIn(e: FormEvent): Promise<void> {
    e.preventDefault();
    await signInWith(userName.trim(), password);
  }

  /** The create-account side of the landing's box (ADR-053): the same hand,
   *  a different call — POST /api/v1/account/signup instead of login, then
   *  the same start (the cookie is set; the key derives from the password).
   *  A refusal is said on the form in the server's words, the taken name in
   *  one of its own. */
  async function signUpWith(name: string, secret: string, inviteCode: string): Promise<void> {
    const identity = hold.current?.identity;
    if (!identity) return;
    setBusy(true);
    setStage({ kind: "signin", note: null });
    try {
      const res = await fetch("/api/v1/account/signup", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          userName: name,
          password: secret,
          displayName: name,
          ...(inviteCode.trim() ? { inviteCode: inviteCode.trim() } : {}),
        }),
      });
      if (!res.ok) {
        const parsed = (await res.json().catch(() => null)) as { error?: { code?: string; message: string } } | null;
        const code = parsed?.error?.code;
        const note =
          code === "name_taken"
            ? "That user name is already taken — try another, or sign in if it is yours."
            : (parsed?.error?.message ?? `sign-up failed (${res.status})`);
        setStage({ kind: "signin", note });
        setBusy(false);
        return;
      }
      // 201 with signedIn:false is the route's answer when the account was
      // made but its session could not be minted (no cookie): do not start
      // with a session that is not there — say so.
      const createdBody = (await res.json().catch(() => null)) as { signedIn?: boolean } | null;
      if (createdBody?.signedIn === false) {
        setStage({ kind: "signin", note: "Your account was created, but the sign-in did not complete — sign in with your new password." });
        setBusy(false);
        return;
      }
      try {
        await start(secret, identity);
      } catch {
        const ended = await logoutOnSite(fetchImpl);
        if (!ended) {
          releaseIdentity();
          endHere({ kind: "unended" });
          setBusy(false);
          return;
        }
        setStage({ kind: "signin", note: START_FAILED });
      }
    } catch {
      setStage({ kind: "signin", note: "network error — try again" });
    }
    setBusy(false);
  }

  // A sign-in box on another page of the site left two fields for this
  // page: sign in with them, once the form is up and the identity's lock is
  // held — their press there is answered here. Taken once: a second arrival
  // at the form (a start that did not go on) finds nothing. A hand that
  // arrives too late is refused, and the form says so rather than stand
  // there empty. The
  // name goes into the form first, so a wrong password is corrected on a
  // form that still knows the name.
  useEffect(() => {
    if (stage.kind !== "signin" || !hold.current) return;
    const handed = signInHandoff.take(Date.now());
    if (handed.kind === "stale") {
      setStage({ kind: "signin", note: HAND_TOO_LATE });
      return;
    }
    if (handed.kind === "none") return;
    setUserName(handed.fields.userName);
    if (handed.fields.intent === "signup") {
      void signUpWith(handed.fields.userName, handed.fields.password, handed.fields.inviteCode ?? "");
    } else {
      void signInWith(handed.fields.userName, handed.fields.password);
    }
  }, [stage.kind]);

  // The form's words do not outlive the form.
  useEffect(() => {
    if (stage.kind !== "signin") {
      setUserName("");
      setPassword("");
    }
  }, [stage.kind]);

  // The node's clock (app/remote/loop.ts), on THE one timer of this page: a
  // round as often as the node says, at once when the tab is shown again, the
  // network returns, the window is focused, or the person acts — and the
  // timer is taken back when the node stops and when this unmounts. A
  // mailbox that refuses the registration is not hammered meanwhile: the node
  // asks again at its back-off's pace, and one such wake may try once more.
  // The PAGE GOING AWAY closes the node; a cleanup alone does not: React's
  // development double-mount cleans up without the page going anywhere, and
  // a Leave must not go out for that. (The node is never stopped by a
  // cleanup: only the loop is, and the next mount starts its own — the node
  // cannot be left running with no clock.)
  useEffect(() => {
    const live = node.current;
    if (stage.kind !== "ready" || !live) return;
    const running = startLoop(live, waiter, () => void endSession());
    loop.current = running;
    /** The tab is in view again, or the window was focused: a round now —
     *  and, while the mailbox is refusing the registration, the one try a
     *  wake by the person may give it (the node's own rule: once a back-off). */
    const shown = (): void => {
      const visible = document.visibilityState === "visible";
      live.setVisible(visible);
      if (visible) live.personWoke();
      running.wake();
    };
    /** The network is back, or the page came out of the browser's cache:
     *  stale as it is, it reads and drains now. */
    const back = (): void => {
      live.setVisible(document.visibilityState === "visible");
      live.wake();
      running.wake();
    };
    const goingAway = (event: PageTransitionEvent): void => {
      // Kept in the browser's cache to be shown again: frozen, not gone — the node stays.
      if (event.persisted) return;
      running.stop();
      if (loop.current === running) loop.current = null;
      if (node.current === live) node.current = null;
      live.close(); // the Leave, by beacon; every key wiped
      releaseIdentity();
    };
    const shownAgain = (event: PageTransitionEvent): void => {
      if (event.persisted) back(); // out of the browser's cache: read now
    };
    document.addEventListener("visibilitychange", shown);
    window.addEventListener("online", back);
    window.addEventListener("focus", shown);
    window.addEventListener("pagehide", goingAway);
    window.addEventListener("pageshow", shownAgain);
    live.setVisible(document.visibilityState === "visible");
    running.wake();
    return () => {
      running.stop();
      if (loop.current === running) loop.current = null;
      document.removeEventListener("visibilitychange", shown);
      window.removeEventListener("online", back);
      window.removeEventListener("focus", shown);
      window.removeEventListener("pagehide", goingAway);
      window.removeEventListener("pageshow", shownAgain);
    };
  }, [stage.kind]);

  /** The person picked a conversation: for a computer, the node opens its
   *  chat now (its invite goes out at once, not at the next idle round). */
  const pick = (target: Selection): void => {
    setSelection(target);
    if (target === "room") return;
    node.current?.pick(target);
    loop.current?.wake();
  };
  /** The person sent, stopped, or asked the host again: a round now. */
  const acted = (): void => loop.current?.wake();

  if (stage.kind === "opening" || stage.kind === "starting") {
    return (
      <main className="acct-shell">
        <div className={`acct-card ${s.card}`} role="status">
          <h1 className="acct-title">{stage.kind === "opening" ? "Opening" : "Connecting"}</h1>
          <p className={s.plain}>{stage.kind === "opening" ? "one tab to a browser…" : stage.label}</p>
        </div>
      </main>
    );
  }
  if (stage.kind === "blocked") {
    return (
      <main className="acct-shell">
        <div className={`acct-card ${s.card}`}>
          <h1 className="acct-title">Cannot continue</h1>
          <p role="alert" className={s.alert}>
            {stage.sentence}
          </p>
          <button type="button" className={`btn ${s.wide}`} onClick={() => window.location.reload()}>
            Reload
          </button>
        </div>
      </main>
    );
  }
  if (stage.kind === "unended") {
    return (
      <main className="acct-shell">
        <div className={`acct-card ${s.card}`}>
          <h1 className="acct-title">Not signed out</h1>
          <p role="alert" className={s.alert}>
            {SIGN_OUT_UNCONFIRMED}
          </p>
          <button type="button" className={`btn ${s.wide}`} onClick={() => void endSession()}>
            Sign out
          </button>
        </div>
      </main>
    );
  }
  if (stage.kind === "signin") {
    return (
      <main className="acct-shell">
        <form onSubmit={(e) => void signIn(e)} className={`acct-card ${s.card}`}>
          <h1 className="acct-title">Sign in</h1>
          {stage.note && (
            <p role="alert" className={s.alert}>
              {stage.note}
            </p>
          )}
          <label className="acct-label">
            USER NAME
            <input className="acct-input" value={userName} onChange={(e) => setUserName(e.target.value)} autoComplete="username" required maxLength={32} autoFocus />
          </label>
          <label className="acct-label">
            PASSWORD
            <input
              className="acct-input"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="current-password"
              required
              maxLength={256}
            />
          </label>
          <button type="submit" className={`btn ${s.wide}`} disabled={busy}>
            {busy ? "working…" : "sign in"}
          </button>
          <p className={s.createNote}>
            New to Deeparzak?{" "}
            <a href="/?create=1" className={s.createLink}>
              Create an account
            </a>
          </p>
        </form>
      </main>
    );
  }

  const view = node.current?.read() ?? null;
  const live = node.current;
  if (!view || !live) return null;
  if (view.cannotContinue) {
    return (
      <main className="acct-shell">
        <div className={`acct-card ${s.card}`}>
          <h1 className="acct-title">Cannot continue</h1>
          <p role="alert" className={s.alert}>
            {view.problem}
          </p>
          <button type="button" className={`btn ${s.wide}`} onClick={() => void endSession()}>
            Sign out
          </button>
        </div>
      </main>
    );
  }
  return <Chats view={view} node={live} selection={selection} now={nowMs} pick={pick} signOut={() => void endSession()} acted={acted} />;
}
