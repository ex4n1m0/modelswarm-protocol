// What the remote page shows — the browser's counterpart of the app's three
// panes (apps/desktop components AgentChat, PrivateChat, HumanRoomConversation
// and hooks/useChat), as plain data the page draws and the node fills:
//
//   - a pane keeps its lines and the ids its Clear hid (the app's rule, the
//     owner's of 2026-12-26: Clear empties THIS pane's view; a line that
//     arrives afterwards shows);
//   - whether the agent's answer is waited for (useChat/AgentChat
//     `waitingForAnswer`): since the agent pane's last line that says
//     something — an ask of this side waits, an answer or a "was not sent"
//     ends the wait;
//   - where a Stop stands (useChat `stopState`, `stopLost`): taken, the pane
//     says "stopping…" while the thread has not moved and STOP_REACH_MS has
//     not passed; then "did not answer the stop" — until the thread moves.
//
// The wait and the stop are the THREAD's, not the view's: a Clear hides an
// ask, and the pane still says it waits.

/** How long a stop the machine took has to reach that computer, and its
 *  answer to come back (useChat `STOP_REACH_MS`): both can travel by the
 *  server's mailbox, which a computer empties every 60 s — every 5 s while
 *  a browser of the account is around (0.22.0). */
export const STOP_REACH_MS = 150_000;

/** The lines a pane keeps: past this the oldest no longer shown are let go
 *  (HumanRoomConversation `LINES_READ_MAX` is 1,000 for files' sake). */
export const LINES_KEPT_MAX = 500;

export type LineSide = "you" | "them" | "not-sent";

export interface Line {
  id: string;
  ts: number;
  side: LineSide;
  /** Who "them" is — the member's or the computer's name; "" for this side. */
  name: string;
  body: string;
}

export interface Pane {
  lines: Line[];
  /** The ids Clear hid. */
  cleared: string[];
}

/** One computer's two panes, the asks behind its Stop, and the Stop itself
 *  (one thread). */
export interface Talk {
  private: Pane;
  agent: Pane;
  /** Asks of that computer still outstanding there: its Stop is for exactly those. */
  asks: number;
  /** When a stop was taken for this thread; null: none in flight. */
  stopTakenAt: number | null;
  /** The id of the agent pane's last line when it was taken (null: there was
   *  none): the thread has moved once another line is last — by its id, not
   *  its place, so an answer ends a stop at the lines cap all the same. */
  stopAnchor: string | null;
}

/** How the room's chat stands: asked; seated; refused by the host; sealed by
 *  the host; or `behind` — the room moved on to a key this browser does not
 *  hold, and the host did not answer its asks for it: seated still, but the
 *  box is closed (nothing is sealed under the old key). */
export type Phase = "joining" | "seated" | "refused" | "sealed" | "behind";

export interface MachineView {
  installationId: string;
  name: string;
  online: boolean;
  /** A line can go to it now: online, and it proves a chat identity. */
  reachable: boolean;
  /** Why not, in one sentence ("" when it can). */
  reason: string;
}

export interface RemoteView {
  phase: Phase;
  /** The host's last answer to a Join that was not a seat ("" when none). */
  joinAnswer: string;
  machines: MachineView[];
  room: Pane;
  talks: Map<string, Talk>;
  /** Something went wrong that the person should see ("" when nothing). */
  problem: string;
  /** The account session is gone: the page goes back to the sign-in. */
  signedOut: boolean;
  /** The account names another room than this password derives: nothing
   *  more is done — the sentence is `problem`, and only signing out remains. */
  cannotContinue: boolean;
  /** The session names a host this browser may be seated by. False: none yet. */
  hostNamed: boolean;
}

export const emptyPane = (): Pane => ({ lines: [], cleared: [] });

export const emptyTalk = (): Talk => ({ private: emptyPane(), agent: emptyPane(), asks: 0, stopTakenAt: null, stopAnchor: null });

export const emptyView = (): RemoteView => ({
  phase: "joining",
  joinAnswer: "",
  machines: [],
  room: emptyPane(),
  talks: new Map(),
  problem: "",
  signedOut: false,
  cannotContinue: false,
  hostNamed: false,
});

/** One more line. In the AGENT pane a line moves the thread, so a stop
 *  taken there is over (it said what it had to, or the thread went on). */
export function withLine(talk: Talk, pane: "private" | "agent", line: Line): Talk {
  const lines = [...talk[pane].lines, line];
  const kept = lines.length > LINES_KEPT_MAX ? lines.slice(lines.length - LINES_KEPT_MAX) : lines;
  const shown = new Set(kept.map((l) => l.id));
  const next: Pane = { lines: kept, cleared: talk[pane].cleared.filter((id) => shown.has(id)) };
  if (pane === "agent") {
    return { ...talk, agent: next, stopTakenAt: null, stopAnchor: null };
  }
  return { ...talk, private: next };
}

/** Clear a pane's view: its lines now are hidden; new ones still show. */
export function withCleared(talk: Talk, pane: "private" | "agent"): Talk {
  if (pane === "agent") return { ...talk, agent: paneCleared(talk.agent) };
  return { ...talk, private: paneCleared(talk.private) };
}

/** Clear a pane's view: its lines now are hidden; new ones still show. */
export function paneCleared(pane: Pane): Pane {
  return { lines: pane.lines, cleared: pane.lines.map((l) => l.id) };
}

/** One more line in the room pane. */
export function paneWithLine(pane: Pane, line: Line): Pane {
  const lines = [...pane.lines, line];
  const kept = lines.length > LINES_KEPT_MAX ? lines.slice(lines.length - LINES_KEPT_MAX) : lines;
  const shown = new Set(kept.map((l) => l.id));
  return { lines: kept, cleared: pane.cleared.filter((id) => shown.has(id)) };
}

/** The lines a pane shows now. */
export function shown(pane: Pane): Line[] {
  if (pane.cleared.length === 0) return pane.lines;
  const hidden = new Set(pane.cleared);
  return pane.lines.filter((l) => !hidden.has(l.id));
}

/** AgentChat `waitingForAnswer`: since the agent pane's last line that says
 *  something, this side asked again (and was not answered). */
export function waitingForAnswer(agent: Pane): boolean {
  for (let i = agent.lines.length - 1; i >= 0; i--) {
    const side = agent.lines[i]!.side;
    if (side === "you") return true;
    if (side === "them" || side === "not-sent") return false;
  }
  return false;
}

/** A stop was taken for this thread, against the agent pane's last line. */
export function withStopTaken(talk: Talk, now: number): Talk {
  return { ...talk, stopTakenAt: now, stopAnchor: talk.agent.lines.at(-1)?.id ?? null };
}

export type StopState = "idle" | "stopping" | "lost";

/** Where the Stop of this thread stands (useChat `stopState`, `stopLost`):
 *  none; or taken and the thread has not moved — "stopping" until
 *  STOP_REACH_MS passes, and "lost" from then on. */
export function stopState(talk: Talk, now: number): StopState {
  if (talk.stopTakenAt === null) return "idle";
  const last = talk.agent.lines.at(-1);
  const moved = last === undefined ? talk.stopAnchor !== null : last.id !== talk.stopAnchor;
  if (moved) return "idle";
  return now - talk.stopTakenAt < STOP_REACH_MS ? "stopping" : "lost";
}
