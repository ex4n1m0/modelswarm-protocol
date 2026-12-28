// What the remote page DRAWS — app/remote/chats.tsx, rendered: the one
// browser test that renders a component, by React's own server renderer in
// node (no browser here). It pins the glue lib/browser/draw.ts cannot — that
// what draw.ts says reaches the page in the app's shape: a pane's head
// carries its title, how the thread stands, and its buttons in the app's
// order (Clear, then Stop where there is one); Send sits by the box under the
// log; an empty conversation says its line only where it has one; and the
// node's problem — a mailbox refusing the registration — is up, in an alert,
// for as long as the node says it. What a click does is not exercised here: a
// server render runs no handler (the handlers are draw.ts's, pinned in
// tests/browser-page.test.ts and tests/browser-node.test.ts).

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Chats } from "@/app/remote/chats";
import { CLEAR_TITLE, ROOM_TITLE, STOP_TITLE, WAITING_ANSWER } from "@/lib/browser/draw";
import { RemoteNode, type RemoteNodeDeps } from "@/lib/browser/node";
import type { BrowserSession } from "@/lib/browser/session";
import { STOP_REACH_MS, emptyTalk, withLine, withStopTaken, type Line, type Talk } from "@/lib/browser/view";
import { identityFromSeed } from "@/lib/browser/identity";
import type { HubAnswer } from "@/lib/browser/protocol";

const T = Date.UTC(2026, 11, 27, 12, 0, 0);
/** The hub taking a request, as the real transport answers it. */
const TAKEN: HubAnswer = { status: 200, retryAfterMs: null };

/** A node on nothing, with the account's two computers: Alpha online, Beta
 *  offline (neither proven in the room's chat yet, as after a sign-in). */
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

/** The view is the node's own object: what is put on it is drawn. A computer
 *  that proves itself in the room's chat can be talked to. */
function provable(n: RemoteNode): void {
  n.read().machines = n.read().machines.map((m) => ({ ...m, reachable: m.online, reason: m.online ? "" : m.reason }));
}

/** The page as the person picks `selection`, the clock at `now`. */
function draw(n: RemoteNode, selection: "room" | string, now: number = T): string {
  return renderToStaticMarkup(
    createElement(Chats, {
      view: n.read(),
      node: n,
      selection,
      now: () => now,
      pick: () => undefined,
      signOut: () => undefined,
      acted: () => undefined,
    }),
  );
}

/** What React escaped, back to the words. */
function words(markup: string): string {
  return markup.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

interface DrawnButton {
  label: string;
  /** What it says of itself on hover; null: nothing. */
  title: string | null;
  disabled: boolean;
}

/** Every button of a piece of markup, in order. */
function buttons(markup: string): DrawnButton[] {
  return [...markup.matchAll(/<button([^>]*)>([\s\S]*?)<\/button>/g)].map((m) => {
    const title = / title="([^"]*)"/.exec(m[1]!)?.[1];
    return { label: words(m[2]!.replace(/<[^>]*>/g, "")), title: title === undefined ? null : words(title), disabled: / disabled=""/.test(m[1]!) };
  });
}

/** The list on the left (all before the first title), and each pane from its
 *  title on. */
function drawn(markup: string): { rail: string; panes: { title: string; chunk: string }[] } {
  const parts = markup.split(/(?=<h2)/);
  return {
    rail: parts[0]!,
    panes: parts.slice(1).map((chunk) => ({ title: /^<h2[^>]*>([^<]*)<\/h2>/.exec(chunk)![1]!, chunk })),
  };
}

/** How the thread stands, as the head says it (role="status"); null: nothing said. */
function status(chunk: string): string | null {
  const said = /<span[^>]*role="status">([^<]*)<\/span>/.exec(chunk);
  return said === null ? null : words(said[1]!);
}

/** The line an empty conversation says (the app's); null: none drawn. */
function emptyLine(chunk: string): string | null {
  const said = /<p(?: class="[^"]*")?>([^<]*)<\/p>/.exec(chunk);
  return said === null ? null : words(said[1]!);
}

/** The box: what it suggests, and whether it takes a word. */
function box(chunk: string): { placeholder: string; disabled: boolean } {
  const tag = /<textarea([^>]*)>/.exec(chunk)![1]!;
  return { placeholder: words(/ placeholder="([^"]*)"/.exec(tag)![1]!), disabled: / disabled=""/.test(tag) };
}

/** The lines the log shows: who of them, and what. */
function lines(chunk: string): string[] {
  return [...chunk.matchAll(/<li[^>]*>([\s\S]*?)<\/li>/g)].map((m) => words(m[1]!.replace(/<[^>]*>/g, "")));
}

const line = (id: string, side: Line["side"], name: string, body: string): Line => ({ id, ts: T, side, name, body });

describe("what the remote page draws — the list on the left", () => {
  it("the room's chat, then the account's computers (each with its dot), then Sign out — and nothing else", () => {
    const rail = drawn(draw(node(), "room")).rail;
    expect(buttons(rail)).toEqual([
      { label: "Only Humans Chat", title: ROOM_TITLE, disabled: false },
      { label: "Alpha", title: "Alpha — online", disabled: false },
      { label: "Beta", title: "Beta — offline", disabled: false },
      { label: "Sign out", title: null, disabled: false },
    ]);
    // The account page is a link of the rail, not a button — next to Sign
    // out, and nothing else sits under the computers (ADR-053: the owner
    // looked for the change-password form and the rail never pointed there).
    expect(rail).toMatch(/<a[^>]*href="\/account"[^>]*>Account<\/a>/);
    expect(rail.indexOf(">Account<")).toBeLessThan(rail.indexOf(">Sign out<"));
    expect(rail.match(/aria-hidden="true"/g)).toHaveLength(2); // a dot a computer; the room has none
  });
});

describe("what the remote page draws — a computer's two panes", () => {
  it("one that can be talked to: titled as the app titles them, Clear then Stop in the head, the box with Send under the log", () => {
    const n = node();
    provable(n);
    const markup = draw(n, "inst-alpha");
    const { panes } = drawn(markup);
    expect(panes.map((p) => p.title)).toEqual(["the person at Alpha", "Arzak on Alpha"]);
    // The person's pane as the app has it (PrivateChat.tsx): its head reads lower-case, says this of itself on hover, and is so named for assistive technology — the agent's pane, titled as the app's, has neither.
    expect(panes[0]!.chunk).toMatch(/^<h2[^>]* title="Person to person, end to end — it wakes no agent">the person at Alpha<\/h2>/);
    expect(markup.match(/<section[^>]*aria-label="Private chat with Alpha">/g)).toHaveLength(1);
    expect(/^<h2([^>]*)>/.exec(panes[1]!.chunk)?.[1] ?? "").not.toContain("title=");
    for (const { title, chunk } of panes) {
      const [clear, stop, send, ...rest] = buttons(chunk);
      expect(rest).toEqual([]);
      expect([clear, stop]).toEqual([
        { label: "Clear", title: CLEAR_TITLE, disabled: true }, // nothing shown to clear yet
        { label: "Stop", title: STOP_TITLE, disabled: true }, // no ask outstanding
      ]);
      expect(send).toEqual({ label: "Send", title: null, disabled: true }); // the box is empty
      const head = chunk.indexOf("</header>");
      const boxAt = chunk.indexOf("<textarea");
      expect(head).toBeGreaterThan(0);
      expect(chunk.indexOf(">Clear</button>")).toBeLessThan(chunk.indexOf(">Stop</button>"));
      expect(chunk.indexOf(">Stop</button>")).toBeLessThan(head); // both in the head, Clear first
      expect(head).toBeLessThan(boxAt);
      expect(boxAt).toBeLessThan(chunk.indexOf(">Send</button>")); // Send by the box, under the log
      expect(status(chunk)).toBeNull();
      expect(box(chunk)).toEqual({ placeholder: title === "the person at Alpha" ? "message Alpha…" : "tell Alpha's agent what to do…", disabled: false });
    }
    // The app's line for an empty conversation is the person's pane's alone (PrivateChat.tsx).
    expect(panes.map((p) => emptyLine(p.chunk))).toEqual(["Nothing yet — say hello to the person at Alpha.", null]);
    expect(panes.map((p) => lines(p.chunk))).toEqual([[], []]);
  });

  it("one that cannot be talked to: why, said in each head; both boxes closed, with no empty line", () => {
    const { panes } = drawn(draw(node(), "inst-beta"));
    expect(panes.map((p) => p.title)).toEqual(["the person at Beta", "Arzak on Beta"]);
    for (const { chunk } of panes) {
      expect(status(chunk)).toBe("Beta is offline.");
      expect(box(chunk)).toEqual({ placeholder: "Beta is offline.", disabled: true });
      expect(emptyLine(chunk)).toBeNull();
      expect(buttons(chunk).map((b) => [b.label, b.disabled])).toEqual([
        ["Clear", true],
        ["Stop", true],
        ["Send", true],
      ]);
    }
  });

  it("a conversation: them with their name, this side without it, a word not sent among the lines — and Clear to press there", () => {
    const n = node();
    provable(n);
    n.read().talks.set(
      "inst-alpha",
      withLine(
        withLine(withLine(emptyTalk(), "private", line("p1", "them", "Igor", "<hello> & 'hi'")), "private", line("p2", "you", "", "hello there")),
        "private",
        line("p3", "not-sent", "", "it never left"),
      ),
    );
    const { panes } = drawn(draw(n, "inst-alpha"));
    expect(lines(panes[0]!.chunk)).toEqual(["Igor<hello> & 'hi'", "hello there", "it never left"]);
    expect(emptyLine(panes[0]!.chunk)).toBeNull(); // lines were said: the empty conversation's line is gone
    expect(buttons(panes[0]!.chunk).slice(0, 1)).toEqual([{ label: "Clear", title: CLEAR_TITLE, disabled: false }]);
    expect(lines(panes[1]!.chunk)).toEqual([]); // the agent's pane keeps its own lines
    expect(buttons(panes[1]!.chunk).slice(0, 1)).toEqual([{ label: "Clear", title: CLEAR_TITLE, disabled: true }]);
  });

  it("an ask outstanding: the agent's head says it waits (the app's own words) and Stop is to press on both; a stop in flight: 'stopping…'; lost: said once its wait ran out", () => {
    const n = node();
    provable(n);
    const asked = withLine(emptyTalk(), "agent", line("a1", "you", "", "summarize the notes"));
    const stops = (): string[] => drawn(draw(n, "inst-alpha")).panes.map((p) => {
      const stop = buttons(p.chunk)[1];
      return `${stop?.label} ${stop?.title} ${stop?.disabled}`;
    });
    n.read().talks.set("inst-alpha", { ...asked, asks: 1 });
    expect(drawn(draw(n, "inst-alpha")).panes.map((p) => status(p.chunk))).toEqual([null, WAITING_ANSWER]);
    expect(stops()).toEqual([`Stop ${STOP_TITLE} false`, `Stop ${STOP_TITLE} false`]);
    n.read().talks.set("inst-alpha", { ...withStopTaken(asked, T), asks: 1 });
    expect(drawn(draw(n, "inst-alpha")).panes.map((p) => status(p.chunk))).toEqual([null, "stopping…"]);
    expect(stops()).toEqual([`stopping… ${STOP_TITLE} true`, `stopping… ${STOP_TITLE} true`]);
    const lost = drawn(draw(n, "inst-alpha", T + STOP_REACH_MS)).panes;
    expect(lost.map((p) => status(p.chunk))).toEqual([null, "Alpha did not answer the stop."]);
    // No ask outstanding (answered since): the wait is over, Stop is not offered.
    n.read().talks.set("inst-alpha", { ...withLine(asked, "agent", line("a2", "them", "", "done")), asks: 0 });
    const answered = drawn(draw(n, "inst-alpha")).panes;
    expect(answered.map((p) => status(p.chunk))).toEqual([null, null]);
    expect(stops()).toEqual([`Stop ${STOP_TITLE} true`, `Stop ${STOP_TITLE} true`]);
  });
});

describe("what the remote page draws — the room's chat", () => {
  it("seated: one pane, titled, with Clear in the head and Send by the box — nothing said, no third button", () => {
    const n = node();
    n.read().phase = "seated";
    const { panes } = drawn(draw(n, "room"));
    expect(panes).toHaveLength(1);
    expect(panes[0]!.title).toBe(ROOM_TITLE);
    expect(buttons(panes[0]!.chunk)).toEqual([
      { label: "Clear", title: CLEAR_TITLE, disabled: true },
      { label: "Send", title: null, disabled: true },
    ]);
    expect(status(panes[0]!.chunk)).toBeNull();
    expect(emptyLine(panes[0]!.chunk)).toBeNull();
    expect(box(panes[0]!.chunk)).toEqual({ placeholder: "message the room…", disabled: false });
  });

  it("refused: the host's not answering said in the head, and the button to ask it again — after Clear, before Send", () => {
    const n = node();
    n.read().phase = "refused";
    const { panes } = drawn(draw(n, "room"));
    expect(status(panes[0]!.chunk)).toBe("the room's host did not answer");
    expect(buttons(panes[0]!.chunk)).toEqual([
      { label: "Clear", title: CLEAR_TITLE, disabled: true },
      { label: "Ask the host again", title: "Send the Join to the room's host again, from the start", disabled: false },
      { label: "Send", title: null, disabled: true },
    ]);
    expect(box(panes[0]!.chunk)).toEqual({ placeholder: "the room's host did not answer", disabled: true });
  });
});

describe("what the remote page draws — something went wrong", () => {
  it("a mailbox refusing the registration: its sentence is up in an alert, over the panes, for as long as the node says it", () => {
    const n = node();
    const sentence = "the chat's mailbox refused the registration (503)";
    expect(draw(n, "room")).not.toMatch(/role="alert"/);
    n.read().problem = sentence;
    const markup = draw(n, "inst-alpha");
    expect([...markup.matchAll(/<p role="alert"[^>]*>([^<]*)<\/p>/g)].map((m) => words(m[1]!))).toEqual([sentence]);
    expect(markup.indexOf("refused the registration (503)")).toBeLessThan(markup.indexOf("<h2")); // over the panes
    expect(drawn(markup).panes.map((p) => p.title)).toEqual(["the person at Alpha", "Arzak on Alpha"]); // which still draw
    n.read().problem = "";
    expect(draw(n, "inst-alpha")).not.toMatch(/role="alert"/);
  });
});
