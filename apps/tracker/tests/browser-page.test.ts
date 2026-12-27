// What the remote page says (lib/browser/draw.ts) from a real node's view:
// the list on the left, the room's chat, and per computer the person's chat
// and Arzak's — a box closed while its computer is offline, the sentences for
// a stop and a wait, the host asked again only once it refused. Nothing local
// is offered: this browser is no row of the list. (app/remote/chats.tsx draws
// nothing but what this module says; what the node answers to the person's
// words is tests/browser-node.test.ts.)

import { describe, expect, it } from "vitest";
import { AGENT_TITLE, CLEAR_TITLE, PERSON_HINT, PERSON_LABEL, PERSON_TITLE, ROOM_TITLE, SEALED, STOP_TITLE, WAITING_ANSWER, agentNote, enterSends, panesFor, rail, roomExtra, roomNote, usable } from "@/lib/browser/draw";
import { BEHIND_KEY, RemoteNode, type RemoteNodeDeps } from "@/lib/browser/node";
import type { BrowserSession } from "@/lib/browser/session";
import { STOP_REACH_MS, emptyTalk, withLine, withStopTaken, type MachineView, type Talk } from "@/lib/browser/view";
import { identityFromSeed } from "@/lib/browser/identity";
import type { HubAnswer } from "@/lib/browser/protocol";

const T = Date.UTC(2026, 11, 27, 12, 0, 0);
/** The hub taking a request, as the real transport answers it. */
const TAKEN: HubAnswer = { status: 200, retryAfterMs: null };

/** A node on nothing, with the account's two computers: Alpha online, Beta
 *  offline. The session carries this browser's registration, as the page's
 *  start leaves it; the account names no host. */
function node(): RemoteNode {
  const identity = identityFromSeed(new Uint8Array(32).fill(3));
  const node = new RemoteNode({
    now: () => T,
    identity,
    accountRoom: { effectiveGk: new Uint8Array(32), roomHex: "00".repeat(16) },
    userName: "fleetowner",
    hub: {
      reg: async () => TAKEN,
      mailPush: async () => TAKEN,
      mailDrain: async () => ({ ...TAKEN, items: [] }),
    },
    session: { fetch: async () => ({ status: 200, session: null as BrowserSession | null }), register: async () => 200 },
    sendBeacon: () => true,
    randomBytes: (length) => new Uint8Array(length),
    emit: () => undefined,
  } satisfies RemoteNodeDeps);
  node.adoptSession({
    userName: "fleetowner",
    roomSuffix: null,
    browser: { peerId: identity.peerId, publicKeyB64: identity.publicKeyB64, name: "fleetowner (browser)", expiresAtMs: T + 86_400_000 },
    roomHost: null,
    machines: [
      { installationId: "inst-alpha", label: "Alpha", online: true, chatPeerId: null, chatPeerProof: null, appVersion: null },
      { installationId: "inst-beta", label: "Beta", online: false, chatPeerId: null, chatPeerProof: null, appVersion: null },
    ],
  });
  return node;
}

const talk = (): Talk =>
  withLine(
    withLine(emptyTalk(), "private", { id: "p1", ts: T, side: "them", name: "", body: "hello from the person" }),
    "agent",
    { id: "a1", ts: T, side: "you", name: "", body: "summarize the notes" },
  );

describe("what the remote page says — the list on the left", () => {
  it("the room's chat, then the account's computers by name, each saying online or offline", () => {
    expect(rail(node().read())).toEqual([
      { key: "room", name: "Only Humans Chat", online: null, title: "Only Humans Chat" },
      { key: "inst-alpha", name: "Alpha", online: true, title: "Alpha — online" },
      { key: "inst-beta", name: "Beta", online: false, title: "Beta — offline" },
    ]);
  });

  it("nothing local: this browser is no row of the list, whatever it is called in the room", () => {
    const view = node().read();
    view.machines = view.machines.map((m) => ({ ...m, name: `the ${m.name} computer` }));
    const rows = rail(view).map((row) => `${row.key} ${row.name}`);
    expect(rows).toHaveLength(3);
    for (const row of rows) expect(row.includes("browser")).toBe(false);
    expect(rows.join(" ")).not.toMatch(/remove|update|commander/i);
  });

  it("a computer of no name yet is called by the first characters of its id", () => {
    const machine: MachineView = { installationId: "abcdef1234567890", name: "abcdef12…", online: true, reachable: true, reason: "" };
    const view = node().read();
    view.machines = [machine];
    expect(rail(view)[1]?.title).toBe("abcdef12… — online");
  });
});

describe("what the remote page says — the room's chat", () => {
  it("the box is closed until the seat: 'connecting…' while a named host is waited for", () => {
    const view = node().read();
    expect(view.phase).toBe("joining");
    view.hostNamed = true;
    expect(roomNote(view)).toBe("connecting…");
    expect(usable({ reachable: view.phase === "seated", reason: roomNote(view) ?? "" })).toEqual({ canSend: false, whyNot: "connecting…" });
    expect(roomExtra(view)).toBeNull();
  });

  it("no host named yet: the box is closed, and it says a computer of the account has to open the room", () => {
    const view = node().read();
    expect([view.phase, view.hostNamed]).toEqual(["joining", false]);
    expect(roomNote(view)).toBe("waiting for a computer of this account to open the room…");
    expect(usable({ reachable: view.phase === "seated", reason: roomNote(view) ?? "" })).toEqual({
      canSend: false,
      whyNot: "waiting for a computer of this account to open the room…",
    });
    expect(roomExtra(view)).toBeNull();
  });

  it("the host left: its word stands until the next answer names whom to ask", () => {
    const view = node().read();
    view.hostNamed = true;
    view.joinAnswer = "the host left";
    expect(roomNote(view)).toBe("the host left");
  });

  it("seated: open, and nothing to say", () => {
    const view = node().read();
    view.phase = "seated";
    expect(roomNote(view)).toBeNull();
    expect(roomExtra(view)).toBeNull();
  });

  it("refused: the host's own word if it gave one, else that it did not answer — and it can be asked again", () => {
    const silent = node().read();
    silent.phase = "refused";
    expect(roomNote(silent)).toBe("the room's host did not answer");
    expect(roomExtra(silent)).toEqual({ label: "Ask the host again" });
    const answered = node().read();
    answered.phase = "refused";
    answered.joinAnswer = "join refused";
    expect(roomNote(answered)).toBe("join refused");
  });

  it("sealed: the latch's wait (it re-arms by itself), with the host's reason — and no button", () => {
    const view = node().read();
    view.phase = "sealed";
    view.joinAnswer = "room-sealed: the room key was rotated";
    expect(roomNote(view)).toBe("the room's host sealed its chat — this browser asks again in five minutes (the room key was rotated)");
    expect(roomExtra(view)).toBeNull();
    const bare = node().read();
    bare.phase = "sealed";
    bare.joinAnswer = "room-sealed";
    expect(roomNote(bare)).toBe(SEALED);
    expect(roomExtra(bare)).toBeNull();
  });

  it("behind the room's key — the host did not answer this browser's asks for it: the box is closed, that is said, and there is no button", () => {
    const n = node();
    n.read().phase = "behind";
    expect(BEHIND_KEY).toBe("the room's key changed and the host did not answer this browser's asks for it — nothing is sent to the room until it does");
    expect(roomNote(n.read())).toBe(BEHIND_KEY);
    expect(roomExtra(n.read())).toBeNull();
    expect(panesFor(n.read(), n, "room", T, () => undefined)[0]).toMatchObject({ canSend: false, note: BEHIND_KEY, placeholder: "message the room…" });
  });
});

describe("what the remote page says — a computer's two chats", () => {
  it("the titles — the app's own words (the person's pane reads lower-case, as its head does)", () => {
    // apps/desktop/src/components/PrivateChat.tsx: L147 the head's title, L145 what it says on hover, L142 the pane's aria-label.
    expect(PERSON_TITLE("Alpha")).toBe("the person at Alpha");
    expect(PERSON_HINT).toBe("Person to person, end to end — it wakes no agent");
    expect(PERSON_LABEL("Alpha")).toBe("Private chat with Alpha");
    expect(AGENT_TITLE("Alpha")).toBe("Arzak on Alpha");
    expect(ROOM_TITLE).toBe("Only Humans Chat");
  });

  it("offline, or online without a proven chat identity: both boxes closed, and why", () => {
    const beta = node().read().machines[1];
    if (!beta) throw new Error("no Beta");
    expect([beta.online, beta.reachable, beta.reason]).toEqual([false, false, "Beta is offline."]);
    expect(usable(beta)).toEqual({ canSend: false, whyNot: "Beta is offline." });
    expect(agentNote(talk(), "Beta", beta.reason, T)).toBe("Beta is offline.");
    const unidentified: MachineView = {
      ...beta,
      online: true,
      reachable: false,
      reason: "Beta has not joined this room's chat yet — try again in a minute.",
    };
    expect(usable(unidentified)).toEqual({ canSend: false, whyNot: unidentified.reason });
    expect(usable({ ...beta, reachable: true, reason: "" })).toEqual({ canSend: true, whyNot: null });
  });

  it("waiting for the answer since this side asked — in the app's own words (AgentChat.tsx `WAITING_ANSWER`)", () => {
    expect(WAITING_ANSWER).toBe("Waiting for their answer…");
    expect(agentNote(talk(), "Alpha", null, T)).toBe(WAITING_ANSWER);
    const answered = withLine(talk(), "agent", { id: "a2", ts: T, side: "them", name: "", body: "done" });
    expect(agentNote(answered, "Alpha", null, T)).toBeNull();
    const unsent = withLine(talk(), "agent", { id: "a3", ts: T, side: "not-sent", name: "", body: "was not sent" });
    expect(agentNote(unsent, "Alpha", null, T)).toBeNull();
  });

  it("'stopping…' from the Stop on — 150 s; then 'Alpha did not answer the stop.' until the thread moves", () => {
    const stopping = withStopTaken(talk(), T);
    expect(agentNote(stopping, "Alpha", null, T)).toBe("stopping…");
    expect(agentNote(stopping, "Alpha", null, T + STOP_REACH_MS - 1)).toBe("stopping…");
    expect(agentNote(stopping, "Alpha", null, T + STOP_REACH_MS)).toBe("Alpha did not answer the stop.");
    // A stop outranks the wait and a closed box alike.
    expect(agentNote(stopping, "Alpha", "Alpha is offline.", T + STOP_REACH_MS)).toBe("Alpha did not answer the stop.");
    // The machine's line came: over, and the wait with it.
    const moved = withLine(stopping, "agent", { id: "a2", ts: T, side: "them", name: "", body: "stopped" });
    expect(agentNote(moved, "Alpha", null, T + STOP_REACH_MS)).toBeNull();
    // The person's own line in the OTHER pane does not end it.
    const chatty = withLine(stopping, "private", { id: "p2", ts: T, side: "them", name: "", body: "still there?" });
    expect(agentNote(chatty, "Alpha", null, T + STOP_REACH_MS)).toBe("Alpha did not answer the stop.");
  });

  it("the box in every pane: Enter sends, Shift+Enter makes a new line — the app's rule (AgentChat, PrivateChat)", () => {
    expect(enterSends("Enter", false)).toBe(true);
    expect(enterSends("Enter", true)).toBe(false);
    expect(enterSends("Enter", false, true)).toBe(false); // the Enter that only confirms an input method's choice
    for (const key of ["a", "Escape", "Tab", "Enter "]) expect(enterSends(key, false), key).toBe(false);
  });

  it("a computer that cannot be talked to is two panes with their boxes CLOSED, saying why — not the room's chat", () => {
    const n = node();
    expect(n.read().talks.size).toBe(0); // nothing was ever said to it
    const panes = panesFor(n.read(), n, "inst-alpha", T, () => undefined);
    const why = "Alpha has not joined this room's chat yet — try again in a minute.";
    expect(panes.map((p) => [p.key, p.title, p.target, p.canSend, p.note])).toEqual([
      ["inst-alpha:private", "the person at Alpha", "private", false, why],
      ["inst-alpha:agent", "Arzak on Alpha", "agent", false, why],
    ]);
    // The app's names for what is not read but hovered or heard: the person's pane's alone, as there (PrivateChat.tsx).
    expect(panes.map((p) => [p.label, p.hint])).toEqual([
      [PERSON_LABEL("Alpha"), PERSON_HINT],
      [undefined, undefined],
    ]);
    expect(panes.map((p) => p.send("hi"))).toEqual([
      { ok: false, reason: why },
      { ok: false, reason: why },
    ]);
    expect(panes.map((p) => p.empty)).toEqual([null, null]); // the say-hello line waits for a chat that can carry one
    // Stop is on BOTH of a computer's panes, as the app has it (the thread is one) — closed with the box.
    for (const pane of panes) expect(pane.extra).toMatchObject({ label: "Stop", title: STOP_TITLE, disabled: true });
  });

  it("the app's own words for its buttons and its empty conversation — nothing of the browser's own", () => {
    // apps/desktop/src/components: AgentChat.tsx L146 ("Clear"), L153 (title), L155 ("Stop"/"stopping…"), L198 ("Send");
    // PrivateChat.tsx L157, L164, L166, L240; its empty line L183-188.
    expect(CLEAR_TITLE).toBe("Clear the messages shown in this pane — new ones still arrive");
    expect(STOP_TITLE).toBe("Stop the task given to their agent");
    const n = node();
    n.read().machines = n.read().machines.map((m) => ({ ...m, reachable: true, reason: "" }));
    const panes = panesFor(n.read(), n, "inst-alpha", T, () => undefined);
    expect(panes.map((p) => [p.sendLabel, p.placeholder])).toEqual([
      ["Send", "message Alpha…"],
      ["Send", "tell Alpha's agent what to do…"],
    ]);
    expect(panes.map((p) => p.empty)).toEqual(["Nothing yet — say hello to the person at Alpha.", null]);
    // The room's own button is the browser's (no app counterpart): only once the host refused.
    n.read().phase = "refused";
    expect(panesFor(n.read(), n, "room", T, () => undefined).map((p) => [p.sendLabel, p.placeholder, p.extra?.label])).toEqual([
      ["Send", "message the room…", "Ask the host again"],
    ]);
  });
});
