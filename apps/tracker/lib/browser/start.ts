// The remote page's start (app/remote/page.tsx calls it once the person
// signed in): read the account's session, derive the room from the password,
// cross-check it against the account's word, register this browser on the
// session under its chat key, and read the session again — the account names
// no computer of the room for a browser until it registered. Plain functions
// on an injected fetch and clock, so what the page does before its first
// round is read and tested without a browser.
//
// The password lives in the arguments of one call: it is gone when this
// returns, and nothing here keeps it — never a storage, a cookie, a URL or a
// log. The room's key it derives is in the answer, for the node to hold and
// wipe; a start that fails wipes it here.

import { accountKey, accountRoom, wipe, type AccountRoom } from "./account-key";
import type { ChatIdentity } from "./identity";
import { ROOM_MISMATCH } from "./node";
import {
  ACCOUNT_LOGOUT_PATH,
  browserName,
  createSessionTransport,
  fetchSession,
  registerBrowser,
  roomMatchesSuffix,
  type BrowserSession,
  type SessionTransport,
} from "./session";
import { SiteClock, type FetchLike } from "./protocol";

/** Why a start did not go on. Each is said in a sentence of its own. */
export type StartProblem =
  /** Nobody answered. */
  | { kind: "network" }
  /** The site refused a timestamp: this device's clock is off. */
  | { kind: "clock" }
  /** The room's key could not be derived in this browser. */
  | { kind: "key" }
  /** The site asked to wait (a registration a minute, at the most). */
  | { kind: "wait" }
  /** The account's computers are in another room than this password derives. */
  | { kind: "room" }
  /** The account answered something else — to the session's read, or to the registration. */
  | { kind: "refused"; what: "session" | "register"; status: number };

export type StartResult =
  | { ok: true; room: AccountRoom; session: BrowserSession; transport: SessionTransport }
  /** `ended`: the site said the session is gone — it was deleted, or there
   *  was none. A start that stopped signs the person out; where the site did
   *  not confirm it, the page says so instead of showing a sign-in form. */
  | { ok: false; problem: StartProblem; ended: boolean };

/** How a password and the account's user name become a room: the real one
 *  (Argon2id, about a second in a browser); tests hand in a quick one. */
export type DeriveRoom = (password: string, userName: string) => Promise<AccountRoom>;

const deriveRoom: DeriveRoom = async (password, userName) => {
  const key = await accountKey(password, userName);
  const room = await accountRoom(key);
  wipe(key);
  return room;
};

/** End the account session on the site — its cookie goes with it. Answers
 *  whether the site says the session is gone: it deleted it (200), or there
 *  was none to delete (401 — the route's own word). A request that did not
 *  go through, and any other answer, say it did NOT — and a page that shows
 *  a sign-in form after a sign-out must say so then, not reload: the
 *  session, this browser's registration and the cookie would all stay
 *  behind that form, and the person would think otherwise. (A network that
 *  refuses is no error here: the answer is the caller's to give.) */
export function logoutOnSite(fetchImpl: FetchLike): Promise<boolean> {
  return fetchImpl(ACCOUNT_LOGOUT_PATH, {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    keepalive: true,
    headers: { "content-type": "application/json" },
    body: "{}",
  }).then(
    (res) => res.ok || res.status === 401,
    () => false,
  );
}

/** Where a start is — for the page to say so while the person waits. */
export type StartStep = "session" | "key" | "register";

/** The start, from a sign-in to what the node needs — or why it stopped. */
export async function begin(deps: {
  password: string;
  identity: ChatIdentity;
  fetchImpl: FetchLike;
  now: () => number;
  /** The real one unless a test hands in a quick one. */
  derive?: DeriveRoom;
  /** Told each step as it begins. */
  progress?: (step: StartStep) => void;
}): Promise<StartResult> {
  const stop = async (problem: StartProblem, room?: AccountRoom): Promise<StartResult> => {
    if (room) wipe(room.effectiveGk);
    const ended = await logoutOnSite(deps.fetchImpl);
    return { ok: false, problem, ended };
  };

  // The site's time, read off its answers: every timestamp this start signs
  // is the site's own, not a device clock's that may be off.
  const clock = new SiteClock(deps.now);
  deps.progress?.("session");
  const first = await fetchSession(deps.fetchImpl, clock);
  if (first.status === 0) return stop({ kind: "network" });
  if (first.status !== 200 || first.session === null) return stop({ kind: "refused", what: "session", status: first.status });
  const session = first.session;

  deps.progress?.("key");
  let room: AccountRoom;
  try {
    room = await (deps.derive ?? deriveRoom)(deps.password, session.userName);
  } catch {
    return stop({ kind: "key" });
  }

  // The account names the room's last characters: this browser's OWN room
  // must end with them. It does not — nothing more is done under it.
  if (!roomMatchesSuffix(room.roomHex, session.roomSuffix)) return stop({ kind: "room" }, room);

  deps.progress?.("register");
  const transport = createSessionTransport({
    fetchImpl: deps.fetchImpl,
    identity: deps.identity,
    name: browserName(session.userName),
    roomId: room.roomHex,
    now: deps.now,
    clock,
  });
  const registered = await registerBrowser({
    fetchImpl: deps.fetchImpl,
    identity: deps.identity,
    name: browserName(session.userName),
    roomId: room.roomHex,
    now: deps.now,
    clock,
  });
  // 200: registered. 409 `identity_taken` is the one refusal the account
  // calls retryable, with nothing of it written (the route's header: two
  // holders of one key registering in the same instant): the start goes on
  // all the same — the session it adopts carries no record of this browser,
  // and the node registers again at once behind it (lib/browser/node.ts).
  if (registered.status === 200 || registered.status === 409) {
    // Until this browser registered, the account's answer named no computer
    // of the room it registered for: read it again.
    const again = await transport.fetch();
    if (again.status === 200 && again.session !== null) return { ok: true, room, session: again.session, transport };
    return stop(again.status === 0 ? { kind: "network" } : { kind: "refused", what: "session", status: again.status }, room);
  }
  if (registered.status === 0) return stop({ kind: "network" }, room);
  if (registered.status === 429) return stop({ kind: "wait" }, room);
  if (registered.status === 400 && registered.code === "stale_timestamp") return stop({ kind: "clock" }, room);
  return stop({ kind: "refused", what: "register", status: registered.status }, room);
}

/** What the person reads of a start that stopped — a sentence of its own for each cause. */
export function startSentence(problem: StartProblem): string {
  switch (problem.kind) {
    case "network":
      return "The site did not answer — check this device's connection, then try again.";
    case "clock":
      return "This device's clock is off — the site refused this browser's registration. Set the clock, then try again.";
    case "key":
      return "This browser could not derive the room's key — it needs a current browser.";
    case "wait":
      return "The site asked this browser to wait a minute before it registers again — then sign in again.";
    case "room":
      return ROOM_MISMATCH;
    case "refused":
      if (problem.status === 401) return "The account did not keep the sign-in — try again.";
      return problem.what === "session"
        ? `The account did not answer this browser's session request (${problem.status}).`
        : `The account did not take this browser's registration (${problem.status}).`;
  }
}
