// What the remote page shows once it is signed in (app/remote/chats.tsx draws
// nothing but this): the list on the left, and — for what the person picked —
// the panes: which, titled what, keyed how, where Send goes, which buttons,
// and whether the box is open. Plain functions of the node's view, so they
// are read and tested without a browser.
//
// The words are the desktop app's own where it has them (apps/desktop
// src/components: AgentChat.tsx, PrivateChat.tsx, HumanRoomConversation.tsx):
// the titles (the person's pane as its head reads it, lower-case, with the
// app's own hover title and accessible name), the placeholders, "Send" by the
// box, "Clear" and "Stop" (and "stopping…" while it is) in the head — on both
// of a computer's panes, the thread being one — and Enter to send. An empty
// conversation says what the app's says of it (PrivateChat.tsx: "Nothing yet
// — say hello…"), and only while its box can carry a word.
//
// Nothing local is offered: this browser is no row of the list, and there is
// no Remove, no Update, no Commander.

import { BEHIND_KEY, type RemoteNode, type RemoteView, type SendResult, type StopResult } from "./node";
import { emptyTalk, stopState, waitingForAnswer, type MachineView, type Pane, type Talk } from "./view";

/** "room", or a computer's installation id. */
export type Selection = "room" | string;

export const ROOM_TITLE = "Only Humans Chat";
/** The person's pane, as the app's head reads it (PrivateChat.tsx — lower-case,
 *  as there). */
export const PERSON_TITLE = (name: string): string => `the person at ${name}`;
/** What the app calls that pane for assistive technology (PrivateChat.tsx,
 *  its aria-label). */
export const PERSON_LABEL = (name: string): string => `Private chat with ${name}`;
/** What that title says of itself on hover (PrivateChat.tsx). */
export const PERSON_HINT = "Person to person, end to end — it wakes no agent";
/** The agent's name for the chat with what runs on a computer. */
export const AGENT_TITLE = (name: string): string => `Arzak on ${name}`;

export const CONNECTING = "connecting…";
/** The account names no host yet: a computer of the account has to open the
 *  room before anyone can be seated in it. */
export const NO_HOST = "waiting for a computer of this account to open the room…";
/** The host said "room-sealed": a latch that re-arms by itself in five
 *  minutes (net.rs) — there is no button for it. */
export const SEALED = "the room's host sealed its chat — this browser asks again in five minutes";
const REFUSED = "the room's host did not answer";
/** AgentChat.tsx `WAITING_ANSWER`, said while their agent's answer is waited for. */
export const WAITING_ANSWER = "Waiting for their answer…";
/** What each pane's buttons say of themselves (the app's own titles). */
export const CLEAR_TITLE = "Clear the messages shown in this pane — new ones still arrive";
export const STOP_TITLE = "Stop the task given to their agent";

/** How the room's chat stands: nothing once seated; `BEHIND_KEY` while the
 *  room is a key ahead of this browser and the host did not answer for it;
 *  "connecting…" while a host is asked; that a computer has to open the room
 *  when the account names none; the host's own word when it refused; the
 *  sealed latch's wait — with the host's reason where it gave one after the
 *  word "room-sealed". */
export function roomNote(view: RemoteView): string | null {
  if (view.phase === "seated") return null;
  if (view.phase === "behind") return BEHIND_KEY;
  if (view.phase === "sealed") {
    const why = view.joinAnswer.replace(/^room-sealed:?\s*/, "");
    return why ? `${SEALED} (${why})` : SEALED;
  }
  if (view.joinAnswer) return view.joinAnswer;
  if (view.phase === "joining") return view.hostNamed ? CONNECTING : NO_HOST;
  return REFUSED;
}

/** The host can be asked again once it refused (a sealed room re-arms by
 *  itself, as in the core): that button, or none. */
export function roomExtra(view: RemoteView): { label: string } | null {
  return view.phase === "refused" ? { label: "Ask the host again" } : null;
}

/** How the agent's thread stands at `now`: a stop in flight or lost first,
 *  then why the box is closed, then the wait for an answer. */
export function agentNote(talk: Talk, name: string, closed: string | null, now: number): string | null {
  const stop = stopState(talk, now);
  if (stop === "stopping") return "stopping…";
  if (stop === "lost") return `${name} did not answer the stop.`;
  if (closed) return closed;
  return waitingForAnswer(talk.agent) ? WAITING_ANSWER : null;
}

/** A pane is usable only while its computer is online and proves a chat
 *  identity — and the room's only once seated: whether the box is open, and
 *  why not. */
export function usable(box: { reachable: boolean; reason: string }): { canSend: boolean; whyNot: string | null } {
  return box.reachable ? { canSend: true, whyNot: null } : { canSend: false, whyNot: box.reason };
}

/** The app's rule for the box, in every pane (AgentChat `onKeyDown`,
 *  PrivateChat `onKeyDown`): Enter sends, Shift+Enter makes a new line — and
 *  the Enter that only confirms an input method's choice sends nothing. */
export function enterSends(key: string, shiftKey: boolean, composing: boolean = false): boolean {
  return key === "Enter" && !shiftKey && !composing;
}

export interface RailRow {
  key: "room" | string;
  name: string;
  /** Null for the room: it is no computer. */
  online: boolean | null;
  /** What the row says of itself: `${name} — online` or `— offline`. */
  title: string;
}

/** The list on the left: the room's chat, then the account's computers as the
 *  session lists them — and nothing else: this browser is no row of it, and
 *  nothing local is offered here. */
export function rail(view: RemoteView): RailRow[] {
  return [
    { key: "room", name: ROOM_TITLE, online: null, title: ROOM_TITLE },
    ...view.machines.map((machine: MachineView): RailRow => {
      const state = machine.online ? "online" : "offline";
      return { key: machine.installationId, name: machine.name, online: machine.online, title: `${machine.name} — ${state}` };
    }),
  ];
}

/** Where a pane's Send goes. */
export type Target = "room" | "private" | "agent";

/** One button more than Send and Clear. */
export interface ExtraButton {
  label: string;
  /** What it says of itself on hover. */
  title: string;
  disabled: boolean;
  run: () => SendResult | StopResult;
}

/** A pane as the page draws it — and what the person's words in it do. */
export interface ChosenPane {
  /** By the machine and the pane, so one is never drawn as another (the
   *  page keeps a pane's draft under its key): "room", `${id}:private`,
   *  `${id}:agent`. */
  key: string;
  title: string;
  /** What the app calls the pane for assistive technology; absent where the
   *  app gives its pane no such name. */
  label?: string;
  /** What the title says of itself on hover (the app's own); absent: nothing. */
  hint?: string;
  pane: Pane;
  /** The machine's installation id; null for the room. */
  installationId: string | null;
  target: Target;
  /** A sentence by the title: how the thread stands, or why its box is closed. */
  note: string | null;
  /** The app's own word for a conversation nothing was said in yet — shown
   *  only while the box can carry a word (PrivateChat.tsx); null: none. */
  empty: string | null;
  canSend: boolean;
  placeholder: string;
  sendLabel: string;
  send: (text: string) => SendResult;
  clear: () => void;
  extra?: ExtraButton;
}

/** The machine the person picked, if the session lists it. */
export function pickedMachine(view: RemoteView, selection: Selection): MachineView | null {
  if (selection === "room") return null;
  return view.machines.find((m) => m.installationId === selection) ?? null;
}

/** What the main area shows for what the person picked: the room's chat —
 *  or, for a computer the session LISTS, its two chats, whether or not a
 *  line was ever put there (a conversation starts by the person writing
 *  first). The choice is by the machine, never by whether a talk exists. A
 *  pick the list does not know is the room's.
 *
 *  Every send, stop and ask-again calls `acted` once the node took it, so
 *  the page reads and mails at once instead of at its next idle round. */
export function panesFor(view: RemoteView, node: RemoteNode, selection: Selection, now: number, acted: () => void): ChosenPane[] {
  const machine = pickedMachine(view, selection);
  if (machine === null) {
    const box = usable({ reachable: view.phase === "seated", reason: roomNote(view) ?? "" });
    const extra = roomExtra(view);
    return [
      {
        key: "room",
        title: ROOM_TITLE,
        pane: view.room,
        installationId: null,
        target: "room",
        note: box.whyNot,
        empty: null,
        canSend: box.canSend,
        placeholder: "message the room…",
        sendLabel: "Send",
        send: (text) => actThen(acted, () => node.sendRoomText(text)),
        clear: () => node.clear("room"),
        extra:
          extra === null
            ? undefined
            : {
                label: extra.label,
                title: "Send the Join to the room's host again, from the start",
                disabled: false,
                run: () => {
                  node.retryJoin();
                  acted();
                  return { ok: true };
                },
              },
      },
    ];
  }
  const { installationId, name } = machine;
  const talk = view.talks.get(installationId) ?? emptyTalk();
  const box = usable(machine);
  const closed = box.whyNot;
  const stop = stopState(talk, now);
  // The app's, on both of a computer's panes (the task is the thread's, the
  // two panes share it: PrivateChat.tsx, AgentChat.tsx): "Stop", "stopping…"
  // while the stop is in flight — for an ask of that computer still
  // outstanding, and only then.
  const stopButton: ExtraButton = {
    label: stop === "stopping" ? "stopping…" : "Stop",
    title: STOP_TITLE,
    disabled: !box.canSend || talk.asks === 0 || stop !== "idle",
    run: () => actThen(acted, () => node.stopAsks(installationId)),
  };
  return [
    {
      key: `${installationId}:private`,
      title: PERSON_TITLE(name),
      label: PERSON_LABEL(name),
      hint: PERSON_HINT,
      pane: talk.private,
      installationId,
      target: "private",
      note: closed,
      // The app's line — only while the box can carry a word (PrivateChat.tsx).
      empty: box.canSend ? `Nothing yet — say hello to the person at ${name}.` : null,
      canSend: box.canSend,
      placeholder: `message ${name}…`,
      sendLabel: "Send",
      send: (text) => actThen(acted, () => node.sendPrivateText(installationId, text)),
      clear: () => node.clear("private", installationId),
      extra: stopButton,
    },
    {
      key: `${installationId}:agent`,
      title: AGENT_TITLE(name),
      pane: talk.agent,
      installationId,
      target: "agent",
      note: agentNote(talk, name, closed, now),
      empty: null,
      canSend: box.canSend,
      placeholder: `tell ${name}'s agent what to do…`,
      sendLabel: "Send",
      send: (text) => actThen(acted, () => node.askAgent(installationId, text)),
      clear: () => node.clear("agent", installationId),
      extra: stopButton,
    },
  ];
}

/** The person's word goes to the node; the page is told they acted. */
function actThen<T extends SendResult | StopResult>(acted: () => void, act: () => T): T {
  const result = act();
  acted();
  return result;
}
