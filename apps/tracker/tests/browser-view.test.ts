// The remote page's view (lib/browser/view.ts): what the three panes show.
// The rules are the app's (components/AgentChat, PrivateChat,
// HumanRoomConversation and hooks/useChat), read here as plain data.

import { describe, expect, it } from "vitest";
import {
  LINES_KEPT_MAX,
  STOP_REACH_MS,
  emptyTalk,
  paneCleared,
  shown,
  stopState,
  waitingForAnswer,
  withLine,
  withStopTaken,
  type Line,
  type LineSide,
} from "@/lib/browser/view";

const T = Date.UTC(2026, 11, 27, 12, 0, 0);

const line = (id: string, side: LineSide, body = id): Line => ({ id, ts: T, side, name: side === "them" ? "Alpha" : "", body });

describe("the remote page's view — a pane's lines", () => {
  it("keeps its lines, at the most 500: past that the oldest are let go", () => {
    let talk = emptyTalk();
    for (let i = 0; i < LINES_KEPT_MAX + 2; i++) talk = withLine(talk, "private", line(`l${i}`, "them"));
    expect(talk.private.lines).toHaveLength(LINES_KEPT_MAX);
    expect(talk.private.lines[0]?.id).toBe("l2");
    expect(talk.private.lines.at(-1)?.id).toBe(`l${LINES_KEPT_MAX + 1}`);
    expect(talk.agent.lines).toEqual([]); // the other pane is not touched
  });

  it("Clear empties THIS pane's view; a line that arrives afterwards shows — and the other pane keeps its own", () => {
    let talk = withLine(withLine(emptyTalk(), "private", line("a", "you")), "private", line("b", "them"));
    talk = withLine(talk, "agent", line("ask", "you"));
    talk = { ...talk, private: paneCleared(talk.private) };
    expect(shown(talk.private)).toEqual([]);
    expect(shown(talk.agent)).toHaveLength(1);
    talk = withLine(talk, "private", line("c", "them"));
    expect(shown(talk.private).map((l) => l.id)).toEqual(["c"]);
    expect(talk.private.lines).toHaveLength(3); // kept, only hidden
    // A line Clear hid, let go later, leaves the hidden list with it.
    talk = { ...talk, private: { ...talk.private, lines: talk.private.lines.slice(1) } };
    talk = withLine(talk, "private", line("d", "them"));
    expect(talk.private.cleared).toEqual(["b"]);
    expect(shown(talk.private).map((l) => l.id)).toEqual(["c", "d"]);
  });

  it("who 'them' is: the member's or the computer's name, and nothing for this side", () => {
    const talk = withLine(emptyTalk(), "private", { id: "x", ts: T, side: "them", name: "Bernard", body: "hi" });
    expect(talk.private.lines[0]).toEqual({ id: "x", ts: T, side: "them", name: "Bernard", body: "hi" });
    expect(line("y", "you").name).toBe("");
    expect(line("z", "not-sent").name).toBe("");
  });
});

describe("the remote page's view — the wait for an answer", () => {
  it("since the agent pane's last line that says something, an ask of this side waits; an answer or a 'was not sent' ends the wait", () => {
    let talk = emptyTalk();
    expect(waitingForAnswer(talk.agent)).toBe(false);
    talk = withLine(talk, "agent", line("ask", "you"));
    expect(waitingForAnswer(talk.agent)).toBe(true);
    talk = withLine(talk, "agent", line("answer", "them"));
    expect(waitingForAnswer(talk.agent)).toBe(false);
    talk = withLine(talk, "agent", line("ask 2", "you"));
    expect(waitingForAnswer(talk.agent)).toBe(true);
    talk = withLine(talk, "agent", line("ask 2", "not-sent"));
    expect(waitingForAnswer(talk.agent)).toBe(false);
  });

  it("the wait is the THREAD's, not the view's: a Clear hides the ask, and the pane still says it waits", () => {
    let talk = withLine(emptyTalk(), "agent", line("ask", "you"));
    talk = { ...talk, agent: paneCleared(talk.agent) };
    expect(shown(talk.agent)).toEqual([]);
    expect(waitingForAnswer(talk.agent)).toBe(true);
  });
});

describe("the remote page's view — where a Stop stands", () => {
  it("taken: 'stopping' while the thread has not moved; 'lost' from 150 s on; nothing before one was taken", () => {
    let talk = withLine(withLine(emptyTalk(), "agent", line("ask", "you")), "agent", line("ask 2", "you"));
    expect(stopState(talk, T)).toBe("idle");
    talk = withStopTaken(talk, T);
    expect(talk.stopTakenAt).toBe(T);
    expect(stopState(talk, T)).toBe("stopping");
    expect(stopState(talk, T + STOP_REACH_MS - 1)).toBe("stopping");
    expect(stopState(talk, T + STOP_REACH_MS)).toBe("lost");
    expect(STOP_REACH_MS).toBe(150_000);
  });

  it("the machine's line ends it — the thread moved; a line in the OTHER pane does not", () => {
    let talk = withStopTaken(withLine(emptyTalk(), "agent", line("ask", "you")), T);
    talk = withLine(talk, "private", line("hi", "them"));
    expect(stopState(talk, T + 1)).toBe("stopping");
    talk = withLine(talk, "agent", line("stopped", "them"));
    expect(stopState(talk, T + 1)).toBe("idle");
    expect(talk.stopTakenAt).toBeNull();
  });

  it("a Clear does not end a stop: it is the thread's", () => {
    let talk = withStopTaken(withLine(emptyTalk(), "agent", line("ask", "you")), T);
    talk = { ...talk, agent: paneCleared(talk.agent) };
    expect(shown(talk.agent)).toEqual([]);
    expect(stopState(talk, T)).toBe("stopping");
  });

  it("'the thread moved' is read by the last line's ID — not by how many lines there are", () => {
    // A stop taken on a full pane anchors to the line that is last by its id.
    let full = emptyTalk();
    for (let i = 0; i < LINES_KEPT_MAX; i++) full = withLine(full, "agent", line(`l${i}`, "you"));
    const stopping = withStopTaken(full, T);
    expect(stopping.stopAnchor).toBe(`l${LINES_KEPT_MAX - 1}`);
    // As many lines as before, another one last (the oldest let go): moved.
    const anotherLast = { ...stopping, agent: { lines: [...stopping.agent.lines.slice(1), line("the answer", "them")], cleared: [] } };
    expect(anotherLast.agent.lines).toHaveLength(LINES_KEPT_MAX);
    expect(stopState(anotherLast, T + 1)).toBe("idle");
    // One line fewer, the same one last: the thread did not move.
    const sameLast = { ...stopping, agent: { lines: stopping.agent.lines.slice(1), cleared: [] } };
    expect(stopState(sameLast, T + 1)).toBe("stopping");
    // And the answer as it really arrives ends the stop: any line in Arzak's pane is the thread moving.
    expect(stopState(withLine(stopping, "agent", line("the answer", "them")), T + 1)).toBe("idle");
    // A stop taken while the pane was empty (no id to anchor to) moves with the first line there is.
    const fromNothing = withStopTaken(emptyTalk(), T);
    expect(fromNothing.stopAnchor).toBeNull();
    expect(stopState(fromNothing, T)).toBe("stopping");
    expect(stopState({ ...fromNothing, agent: { lines: [line("first", "them")], cleared: [] } }, T)).toBe("idle");
  });
});

describe("the remote page's view — two stops", () => {
  it("a second Stop is taken against the lines there are now", () => {
    let talk = withStopTaken(withLine(emptyTalk(), "agent", line("ask", "you")), T);
    talk = withStopTaken(withLine(talk, "agent", line("ask 2", "you")), T + 1000);
    expect(stopState(talk, T + STOP_REACH_MS + 999)).toBe("stopping"); // the first one's time is not the second's
    expect(stopState(talk, T + 1000 + STOP_REACH_MS)).toBe("lost");
  });
});
