// The DeepMulti frame shapes the browser sends and reads inside sealed
// frames (lib/browser/deepmulti.ts), as the app's Rust packs and unpacks
// them: each made and read back, the Rust's own good and bad examples (the
// test lists of agent_dm.rs and human_dm.rs) refused or taken the same way,
// and the room line's text convention read without ever decoding a byte.

import { describe, expect, it } from "vitest";
import {
  AGENT_KIND,
  ASK_MAX_AGE_MS,
  DM_PENDING_MAX_MS,
  HUMAN_KIND,
  HUMAN_LINE_PREFIX,
  MAX_TEXT_BYTES,
  NOT_TAKEN_REPLY,
  OUTSTANDING_MS,
  ROOM_BODY_MAX_BYTES,
  STOP_GOOD_MS,
  STOP_SINCE,
  STOP_WAIT_MS,
  IdMinter,
  clipText,
  isAgentCall,
  isAppVersion,
  isHumanLineId,
  packAgent,
  packHuman,
  readAgent,
  readHuman,
  roomLineText,
  textBytes,
  tooOldToStop,
  versionNumbers,
  type AgentWire,
} from "@/lib/browser/deepmulti";

const message = (role: AgentWire["role"], call: string, text: string): AgentWire => ({
  role,
  call,
  text,
  ts_ms: 1_760_000_000_000,
  by: "person",
  good_ms: null,
  for_call: null,
});

describe("browser deepmulti: an agent frame", () => {
  it("travels as the Rust packs it — one kind, one shape, its field order", () => {
    for (const role of ["ask", "reply", "not-taken", "stop"] as const) {
      const packed = packAgent(message(role, "agentdm-1-0", "run this"));
      expect(packed.startsWith('{"kind":"DeepMulti-agent-v1"')).toBe(true);
      expect(readAgent(packed)).toEqual(message(role, "agentdm-1-0", "run this"));
    }
    // The exact bytes for a plain one: no `for_call` when there is none,
    // `good_ms` written null when there is none (serde writes `None` as null).
    expect(packAgent(message("ask", "agentdm-9", "x"))).toBe(
      '{"kind":"DeepMulti-agent-v1","role":"ask","call":"agentdm-9","text":"x","ts_ms":1760000000000,"by":"person","good_ms":null}',
    );
    // A person's ask, as the box sends it; a stop, naming its ask.
    expect(
      packAgent({ role: "ask", call: "agentdm-5-1", text: "open Notepad", ts_ms: 7, by: "person", good_ms: 600_000, for_call: null }),
    ).toBe(
      '{"kind":"DeepMulti-agent-v1","role":"ask","call":"agentdm-5-1","text":"open Notepad","ts_ms":7,"by":"person","good_ms":600000}',
    );
    const stop = packAgent({ role: "stop", call: "agentdm-8-2", text: "", ts_ms: 9, by: "person", good_ms: 60_000, for_call: "agentdm-5-1" });
    expect(stop).toBe(
      '{"kind":"DeepMulti-agent-v1","role":"stop","call":"agentdm-8-2","text":"","ts_ms":9,"by":"person","good_ms":60000,"for_call":"agentdm-5-1"}',
    );
    expect(readAgent(stop)).toEqual({ role: "stop", call: "agentdm-8-2", text: "", ts_ms: 9, by: "person", good_ms: 60_000, for_call: "agentdm-5-1" });
    expect(AGENT_KIND).toBe("DeepMulti-agent-v1");
  });

  it("is read as the Rust reads it: a reply with the fields a machine writes", () => {
    // agent_dm.rs send_reply: by is a person's, good_ms none, no for_call.
    const reply = '{"kind":"DeepMulti-agent-v1","role":"reply","call":"agentdm-1760000000000-3","text":"done\\nall good","ts_ms":1760000000001,"by":"person","good_ms":null}';
    expect(readAgent(reply)).toEqual({ role: "reply", call: "agentdm-1760000000000-3", text: "done\nall good", ts_ms: 1760000000001, by: "person", good_ms: null, for_call: null });
    // A build before step 4: no `by`, no `good_ms` — a person's, as it always was.
    expect(readAgent('{"kind":"DeepMulti-agent-v1","role":"ask","call":"agentdm-9","text":"x","ts_ms":1}')).toEqual({
      role: "ask",
      call: "agentdm-9",
      text: "x",
      ts_ms: 1,
      by: "person",
      good_ms: null,
      for_call: null,
    });
    // The assistant's word is kept; a word this build does not know reads as a person's.
    expect(readAgent('{"kind":"DeepMulti-agent-v1","role":"ask","call":"agentdm-9","text":"x","ts_ms":1,"by":"assistant","good_ms":null}')!.by).toBe("assistant");
    expect(readAgent('{"kind":"DeepMulti-agent-v1","role":"ask","call":"agentdm-9","text":"x","ts_ms":1,"by":"robot","good_ms":null}')!.by).toBe("person");
    // A field this build does not know is ignored, as serde ignores it.
    expect(readAgent('{"kind":"DeepMulti-agent-v1","role":"reply","call":"agentdm-9","text":"x","ts_ms":1,"extra":{"a":1}}')!.role).toBe("reply");
  });

  it("is nobody's when it is not an exact one — never read as an instruction", () => {
    // The Rust's own list (agent_dm.rs), and the rest of what serde refuses.
    const nobody = [
      "",
      "run this",
      "null",
      "[]",
      "42",
      '{"kind":"DeepHumans-agent-v1","role":"ask","call":"agentdm-9","text":"x","ts_ms":1}',
      '{"kind":"DeepMulti-human-v1","id":"humandm-9","text":"x"}',
      '{"kind":"DeepMulti-agent-v1","role":"orders","call":"agentdm-9","text":"x","ts_ms":1}',
      '{"kind":"DeepMulti-agent-v1","role":"","call":"agentdm-9","text":"x","ts_ms":1}',
      '{"kind":"DeepMulti-agent-v1","role":"ASK","call":"agentdm-9","text":"x","ts_ms":1}',
      '{"kind":"DeepMulti-agent-v1","role":"ask","call":"","text":"x","ts_ms":1}',
      '{"kind":"DeepMulti-agent-v1","role":"ask","call":"has space","text":"x","ts_ms":1}',
      '{"kind":"DeepMulti-agent-v1","role":"reply","text":"no call","ts_ms":1}',
      '{"kind":"DeepMulti-agent-v1","role":"ask","call":"agentdm-9","text":"no time"}',
      '{"kind":"DeepMulti-agent-v1","role":"ask","call":"agentdm-9","text":"x"}',
      '{"kind":"DeepMulti-agent-v1","role":"ask","call":"agentdm-9","text":"x","ts_ms":-1}',
      '{"kind":"DeepMulti-agent-v1","role":"ask","call":"agentdm-9","text":"x","ts_ms":1.5}',
      '{"kind":"DeepMulti-agent-v1","role":"ask","call":"agentdm-9","text":"x","ts_ms":"1"}',
      '{"kind":"DeepMulti-agent-v1","role":"ask","call":"agentdm-9","ts_ms":1}',
      '{"kind":"DeepMulti-agent-v1","role":"ask","call":"agentdm-9","text":5,"ts_ms":1}',
      '{"kind":"DeepMulti-agent-v1","role":"ask","call":"agentdm-9","text":"x","ts_ms":1,"by":7}',
      '{"kind":"DeepMulti-agent-v1","role":"ask","call":"agentdm-9","text":"x","ts_ms":1,"good_ms":"600000"}',
      '{"kind":"DeepMulti-agent-v1","role":"stop","call":"agentdm-9","text":"x","ts_ms":1,"for_call":9}',
      `{"kind":"DeepMulti-agent-v1","role":"ask","call":"agentdm-${"1".repeat(57)}","text":"x","ts_ms":1}`, // 65 bytes
      '{"kind":"DeepMulti-agent-v1","role":"ask","call":"agentdm/1","text":"x","ts_ms":1}',
      '{"kind":"DeepMulti-agent-v1","role":"ask","call":"agentdm-1\\n","text":"x","ts_ms":1}',
      "{not json",
      '{"kind":"DeepMulti-agent-v1","role":"ask","call":"agentdm-9","text":"x","ts_ms":1} {"a":1}',
    ];
    for (const body of nobody) expect(readAgent(body), body).toBeNull();
    // Sixty-four bytes is the most a call id may be: one of that length reads.
    expect(readAgent('{"kind":"DeepMulti-agent-v1","role":"ask","call":"agentdm-9","text":"x","ts_ms":1}')).not.toBeNull();
    expect(isAgentCall(`agentdm-${"a".repeat(56)}`)).toBe(true); // 8 + 56 = 64
    expect(isAgentCall(`agentdm-${"a".repeat(57)}`)).toBe(false); // 65
    expect(isAgentCall("fleet-1")).toBe(true); // what answers an ask carries whatever the ask did
  });
});

describe("browser deepmulti: a person's line", () => {
  it("travels as the Rust packs it and comes back as it was", () => {
    const packed = packHuman({ id: "humandm-1-0", text: "hi mom" });
    expect(packed.startsWith('{"kind":"DeepMulti-human-v1"')).toBe(true);
    expect(packed).toBe('{"kind":"DeepMulti-human-v1","id":"humandm-1-0","text":"hi mom"}');
    expect(readHuman(packed)).toEqual({ id: "humandm-1-0", text: "hi mom" });
    expect(readHuman(packHuman({ id: "humandm-1760000000000-1", text: "are you there 😀" }))).toEqual({
      id: "humandm-1760000000000-1",
      text: "are you there 😀",
    });
    expect(HUMAN_KIND).toBe("DeepMulti-human-v1");
    expect(HUMAN_LINE_PREFIX).toBe("humandm-");
  });

  it("is nobody's when it is not one of ours — the other kind included", () => {
    // The Rust's own list (human_dm.rs), and the shape rule of ids.
    const nobody = [
      "",
      "hi mom",
      '{"kind":"DeepMulti-agent-v1","role":"ask","call":"agentdm-9","text":"x","ts_ms":1}',
      '{"kind":"DeepHumans-v1","id":"humandm-9","text":"x"}',
      '{"kind":"DeepMulti-human-v1","id":"","text":"x"}',
      '{"kind":"DeepMulti-human-v1","id":"has space","text":"x"}',
      '{"kind":"DeepMulti-human-v1","text":"no id"}',
      '{"kind":"DeepMulti-human-v1","id":"agentdm-1-0","text":"x"}',
      '{"kind":"DeepMulti-human-v1","id":"humandm-","text":"x"}',
      '{"kind":"DeepMulti-human-v1","id":"humandm/1","text":"x"}',
      '{"kind":"DeepMulti-human-v1","id":"humandm-1-0"}',
      '{"kind":"DeepMulti-human-v1","id":"humandm-1-0","text":7}',
    ];
    for (const body of nobody) expect(readHuman(body), body).toBeNull();
    expect(isHumanLineId("humandm-1760000000000-0")).toBe(true);
    expect(isHumanLineId("humandm-1-2\\n")).toBe(false);
    for (const id of ["agentdm-1-0", "x", "", "has space", "humandm/1", "humandm-"]) expect(isHumanLineId(id), id).toBe(false);
    // The quiet rollout, both ways: each reader takes the other's line for nobody's.
    expect(readAgent(packHuman({ id: "humandm-1-0", text: "x" }))).toBeNull();
    expect(readHuman(packAgent(message("reply", "agentdm-1-0", "done")))).toBeNull();
  });
});

describe("browser deepmulti: text bounds, ids and a room line's text", () => {
  it("clips text on a character boundary, never inside one", () => {
    expect(clipText("short")).toBe("short");
    const long = "é".repeat(MAX_TEXT_BYTES); // two bytes each
    const got = clipText(long);
    expect(textBytes(got)).toBeLessThanOrEqual(MAX_TEXT_BYTES);
    expect(textBytes(got)).toBeGreaterThanOrEqual(MAX_TEXT_BYTES - 1);
    expect([...got].every((c) => c === "é")).toBe(true);
    // Exactly at the bound is not clipped.
    expect(clipText("a".repeat(MAX_TEXT_BYTES)).length).toBe(MAX_TEXT_BYTES);
    expect(clipText("a".repeat(MAX_TEXT_BYTES + 1)).length).toBe(MAX_TEXT_BYTES);
    // Four bytes a character (an emoji): still cut where a character starts.
    const emoji = clipText("😀".repeat(3000));
    expect(textBytes(emoji)).toBe(8192);
    expect([...emoji].every((c) => c === "😀")).toBe(true);
  });

  it("mints ids no two alike, in the shape both readers take", () => {
    const asks = new IdMinter("agentdm-");
    const lines = new IdMinter("humandm-");
    const one = asks.next(1760000000000.7);
    expect(one).toBe("agentdm-1760000000000-0");
    expect(asks.next(1760000000000)).toBe("agentdm-1760000000000-1");
    expect(lines.next(5)).toBe("humandm-5-0");
    expect(isAgentCall(one)).toBe(true);
    expect(isHumanLineId(lines.next(5))).toBe(true);
  });

  it("names the bounds of the app", () => {
    expect(ASK_MAX_AGE_MS).toBe(10 * 60_000);
    expect(STOP_GOOD_MS).toBe(60_000);
    expect(STOP_WAIT_MS).toBe(30_000);
    expect(OUTSTANDING_MS).toBe(10 * 60_000);
    expect(DM_PENDING_MAX_MS).toBe(10 * 60_000);
    expect(MAX_TEXT_BYTES).toBe(8 * 1024);
    expect(ROOM_BODY_MAX_BYTES).toBe(32_764);
    expect(NOT_TAKEN_REPLY.startsWith("this machine's assistant is busy")).toBe(true);
  });

  it("shows a room line's text, and of a picture or a file only its words", () => {
    expect(roomLineText("hello there 😀")).toBe("hello there 😀");
    expect(roomLineText("")).toBe("");
    // A picture: the caption, said to be one. Its bytes are never shown.
    const picture = JSON.stringify({ ohimg: { d: "UklGRg", w: 640, h: 480, m: "image/webp" }, t: "the lake" });
    const shown = roomLineText(picture);
    expect(shown).toBe("[picture] the lake");
    expect(shown).not.toContain("UklGRg");
    expect(roomLineText(JSON.stringify({ ohimg: { d: "UklGRg", w: 1, h: 1, m: "image/png" }, t: "" }))).toBe("[picture]");
    // A file: its name and caption — not its data.
    const file = JSON.stringify({ ohfile: { d: "aGVsbG8=", n: "notes.txt", m: "text/plain", s: 5 }, t: "the notes" });
    expect(roomLineText(file)).toBe("[file notes.txt] the notes");
    expect(roomLineText(file)).not.toContain("aGVsbG8");
    // A name is the sender's text: nothing invisible in it, and short.
    expect(roomLineText(JSON.stringify({ ohfile: { d: "aGVsbG8=", n: "x\u0000y\u001b[31m\n..\\..\\Windows\\system32\\x.dll" }, t: "" }))).toBe(
      "[file xy[31m..\\..\\Windows\\system32\\x.dll]",
    );
    // Not a whole line of that convention: text, as the app's rule has it.
    expect(roomLineText('{"ohimg":[{"d":1}')).toBe('{"ohimg":[{"d":1}');
    expect(roomLineText('{"ohimg":[]}')).toBe('{"ohimg":[]}');
    expect(roomLineText('{"ohimg":null,"t":"x"}')).toBe('{"ohimg":null,"t":"x"}');
    expect(roomLineText("x".repeat(10) + '{"ohimg":{}}')).toContain("xxxxx");
    // A file line with no name and no caption still says it is one — never its data.
    expect(roomLineText('{"ohfile":{"d":"aGVsbG8"}}')).toBe("[file]");
    expect(roomLineText(JSON.stringify({ ohimg: { d: "x" }, t: 7 }))).toBe("[picture]");
  });
});

describe("browser deepmulti: the build a stop may name (agent_dm.rs `too_old_to_stop`)", () => {
  it("a version as the apps name theirs: two to four numbers, each one to five digits (swarm.rs `is_app_version`)", () => {
    expect(["0.21.0", "0.21", "1.2.3.4", "0.0.0", "12345.1"].map(isAppVersion)).toEqual([true, true, true, true, true]);
    expect(["", "1", "0.21.0.1.2", "v0.21.0", "0.21.0-beta", "0.2①.0", "123456.1", "0..1", " 0.21.0", "0.21.0 "].map(isAppVersion)).toEqual(
      [false, false, false, false, false, false, false, false, false, false],
    );
  });

  it("four numbers to compare by — a part it does not name is nought (`version_numbers`)", () => {
    expect(versionNumbers("0.21")).toEqual([0, 21, 0, 0]);
    expect(versionNumbers("0.21.0")).toEqual([0, 21, 0, 0]);
    expect(versionNumbers("0.21.3")).toEqual([0, 21, 3, 0]);
    expect(versionNumbers("021.0")).toEqual([21, 0, 0, 0]); // digits are digits, as Rust reads them
    // Not a version as the apps name theirs (one number is none): nothing to compare.
    for (const not of ["", "1", "v0.21.0", "0.21.x", "1.2.3.4.5"]) expect(versionNumbers(not), not).toBeNull();
  });

  it("stopped from 0.21.0 on; before it, the app's own sentence; no version, or none of the apps' shape, is an unknown one", () => {
    expect(STOP_SINCE).toBe("0.21.0");
    for (const fine of ["0.21.0", "0.21", "0.21.0.1", "0.22", "1.0"]) expect(tooOldToStop("Alpha", fine), fine).toBeNull();
    for (const old of ["0.20.9", "0.9", "0.0.1", "0.20.99", "0.9.99.99"]) {
      expect(tooOldToStop("Alpha", old), old).toBe(`Alpha still runs Deeparzak ${old} — it needs 0.21.0 or later to be stopped from here`);
    }
    // Place by place, as Rust compares them: 0.21 is 0.21.0; 0.20.99 is before it.
    expect(tooOldToStop("Alpha", "0.20.99")).not.toBeNull();
    const unknown = "Alpha still runs a Deeparzak of an unknown version — it needs 0.21.0 or later to be stopped from here";
    for (const none of [null, "", "unknown", "v0.21.0", "0.21.x"]) expect(tooOldToStop("Alpha", none), String(none)).toBe(unknown);
  });
});
