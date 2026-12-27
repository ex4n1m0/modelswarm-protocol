// What travels inside the sealed frames of a direct conversation and a room
// line — the app's own shapes, made and read exactly as its Rust makes and
// reads them (apps/desktop src-tauri agent_dm.rs, human_dm.rs; the room
// line's text convention: components/chatShare.ts):
//
//   an agent frame   {"kind":"DeepMulti-agent-v1","role":…,"call":…,
//                    "text":…,"ts_ms":…,"by":…,"good_ms":…,"for_call":…}
//   a person's line  {"kind":"DeepMulti-human-v1","id":"humandm-…","text":…}
//   a room line      plain text, or {"ohimg":…,"t":caption} / {"ohfile":…,"t":caption}
//
// A reader that does not know a kind drops the line silently, on either
// side — so the two talks never read each other, and an ask is never read
// as a person's line or the other way round. The browser SENDS asks, stops
// and person's lines only, and room text only; it reads everything.

import { fromUtf8, utf8 } from "./protocol";

export const AGENT_KIND = "DeepMulti-agent-v1";
export const HUMAN_KIND = "DeepMulti-human-v1";
/** An ask over a direct message carries this prefix in its call id. */
export const AGENT_CALL_PREFIX = "agentdm-";
/** A person's direct line carries this prefix in its id. */
export const HUMAN_LINE_PREFIX = "humandm-";

/** One direct message carries at most this much text, in bytes of UTF-8
 *  (agent_dm.rs, human_dm.rs `MAX_TEXT`): what a line may send and store. */
export const MAX_TEXT_BYTES = 8 * 1024;
/** The most a room line's body may be, in bytes of UTF-8 (chat_files.rs
 *  `ROOM_BODY_MAX_BYTES`): over it a sealed line would not fit the mailbox. */
export const ROOM_BODY_MAX_BYTES = 32_764;
export const ROOM_TOO_LARGE = "That message is too large for the chat";

/** agent_dm.rs: how long the far side takes an ask for when the ask does not
 *  say less — as long as a person's box waits for the answer. */
export const ASK_MAX_AGE_MS = 10 * 60_000;
/** agent_dm.rs: what a stop's frame says of how long it is for. */
export const STOP_GOOD_MS = 60_000;
/** agent_dm.rs: how long a stop may wait for its conversation to open. */
export const STOP_WAIT_MS = 30_000;
/** agent_dm.rs `OUTSTANDING_MS`: an ask with no answer is one for this long. */
export const OUTSTANDING_MS = 10 * 60_000;
/** human_dm.rs / agent_dm.rs `DM_PENDING_MAX`: the longest a direct message
 *  may wait for its conversation to open. */
export const DM_PENDING_MAX_MS = 10 * 60_000;

/** What the machine that was asked writes in place of a `not-taken` frame's
 *  text (agent/mod.rs `NOT_TAKEN_REPLY`) — the receiver's own sentence. */
export const NOT_TAKEN_REPLY =
  "this machine's assistant is busy, or has taken more than 20 instructions in the last 10 minutes (an emergency stop, not a usage limit) — try again later";

/** agent_dm.rs `STOP_SINCE`: the build a stop names an ask from (0.21.0, pure
 *  core). A build from before drops the role with no effect. */
export const STOP_SINCE = "0.21.0";

/** swarm.rs `is_app_version`: two to four numbers, each one to five digits. */
export function isAppVersion(text: string): boolean {
  const parts = text.split(".");
  return parts.length >= 2 && parts.length <= 4 && parts.every((part) => /^[0-9]{1,5}$/.test(part));
}

/** agent_dm.rs `version_numbers`: four numbers to compare by — a part it
 *  does not name is nought (`0.21` is `0.21.0`); null for what is not a
 *  version as the apps name theirs. */
export function versionNumbers(text: string): [number, number, number, number] | null {
  if (!isAppVersion(text)) return null;
  const parts = text.split(".");
  return [Number(parts[0]), Number(parts[1]), Number(parts[2] ?? "0"), Number(parts[3] ?? "0")];
}

/** Four numbers compared as Rust compares them, place by place. */
function atLeast(numbers: number[], floor: number[]): boolean {
  for (let place = 0; place < 4; place++) {
    const a = numbers[place] ?? 0;
    const b = floor[place] ?? 0;
    if (a !== b) return a > b;
  }
  return true;
}

/** agent_dm.rs `too_old_to_stop`: why `name` cannot be stopped from here —
 *  its build is before `STOP_SINCE`, or it named no version (a build from
 *  before the orders, which name none: old) — or null when it can be. The
 *  sentence is the app's own. */
export function tooOldToStop(name: string, version: string | null): string | null {
  const unknown = "a Deeparzak of an unknown version";
  let runs = unknown;
  if (version !== null) {
    const numbers = versionNumbers(version);
    if (numbers) {
      const since = versionNumbers(STOP_SINCE) ?? [0, 0, 0, 0];
      if (atLeast(numbers, since)) return null;
      runs = `Deeparzak ${version}`;
    }
  }
  return `${name} still runs ${runs} — it needs ${STOP_SINCE} or later to be stopped from here`;
}

export type AgentRole = "ask" | "reply" | "not-taken" | "stop";
export type AgentBy = "person" | "assistant";

export interface AgentWire {
  role: AgentRole;
  call: string;
  text: string;
  /** When it was sent (Unix ms): an old ask does not run. */
  ts_ms: number;
  by: AgentBy;
  /** How long the far side takes an ASK for, from `ts_ms`; null: the default. */
  good_ms: number | null;
  /** The call id of the ask a stop is FOR; a stop carries it, nothing else does. */
  for_call: string | null;
}

export interface HumanWire {
  id: string;
  text: string;
}

const AGENT_ROLES: readonly AgentRole[] = ["ask", "reply", "not-taken", "stop"];

/** agent_dm.rs `is_call` (and human_dm.rs `is_line` over its own prefix's
 *  rest): ASCII letters, digits, "-" and "_", one to sixty-four bytes. */
function isName(text: string): boolean {
  return text.length > 0 && text.length <= 64 && /^[A-Za-z0-9_-]+$/.test(text);
}

export function isAgentCall(call: string): boolean {
  return isName(call);
}

export function isHumanLineId(id: string): boolean {
  return id.startsWith(HUMAN_LINE_PREFIX) && isName(id.slice(HUMAN_LINE_PREFIX.length));
}

/** agent_dm.rs `clipped` / human_dm.rs `clipped`: no more than MAX_TEXT bytes
 *  of UTF-8, cut on a character's boundary — never inside one. */
export function clipText(text: string): string {
  const bytes = utf8(text);
  if (bytes.length <= MAX_TEXT_BYTES) return text;
  let end = MAX_TEXT_BYTES;
  // A continuation byte (10xxxxxx) is not where a character starts.
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return fromUtf8(bytes.subarray(0, end));
}

/** The UTF-8 length of a text, without keeping its bytes. */
export function textBytes(text: string): number {
  return utf8(text).length;
}

/** A direct message to or from an agent as one line of JSON, in the order
 *  its Rust writes the fields (`for_call` only when there is one). */
export function packAgent(wire: AgentWire): string {
  const onTheWire: Record<string, string | number | null> = {
    kind: AGENT_KIND,
    role: wire.role,
    call: wire.call,
    text: wire.text,
    ts_ms: wire.ts_ms,
    by: wire.by,
    good_ms: wire.good_ms,
  };
  if (wire.for_call !== null) onTheWire.for_call = wire.for_call;
  return JSON.stringify(onTheWire);
}

/** What arrived — or null when it is not one of ours: not JSON, another
 *  kind, a role this build does not know, a call id of another shape. Only
 *  an exact line of ours is ever read — never an instruction out of
 *  something else. (`by` absent, null, or a word this build does not know
 *  reads as a person's, as the Rust's default; `ts_ms` must be a `u64`.) */
export function readAgent(body: string): AgentWire | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const w = parsed as Record<string, unknown>;
  if (w.kind !== AGENT_KIND) return null;
  // A role is read by its exact word; any other is no role of ours.
  const role = AGENT_ROLES.find((candidate) => candidate === w.role);
  if (!role) return null;
  if (typeof w.call !== "string" || !isAgentCall(w.call)) return null;
  if (typeof w.text !== "string") return null;
  if (typeof w.ts_ms !== "number" || !Number.isSafeInteger(w.ts_ms) || w.ts_ms < 0) return null;
  const u64OrNone = (v: unknown): boolean => v === undefined || v === null || (typeof v === "number" && Number.isSafeInteger(v) && v >= 0);
  // serde: `by`, `good_ms` and `for_call` are optional — absent or null is
  // none, and a value of another type makes the whole message unreadable.
  if (typeof w.by !== "undefined" && w.by !== null && typeof w.by !== "string") return null;
  if (!u64OrNone(w.good_ms)) return null;
  if (w.for_call !== undefined && w.for_call !== null && typeof w.for_call !== "string") return null;
  return {
    role,
    call: w.call,
    text: w.text,
    ts_ms: w.ts_ms,
    // Absent on a build before step 4 — and then it reads as a person's, as
    // it always was; a word this build does not know too (agent/mod.rs `By`).
    by: w.by === "assistant" ? "assistant" : "person",
    good_ms: typeof w.good_ms === "number" ? w.good_ms : null,
    for_call: typeof w.for_call === "string" ? w.for_call : null,
  };
}

/** A person's direct line as one line of JSON (human_dm.rs `pack`). */
export function packHuman(wire: HumanWire): string {
  return JSON.stringify({ kind: HUMAN_KIND, id: wire.id, text: wire.text });
}

/** A person's line that arrived — or null when it is not one (human_dm.rs
 *  `unpack`): another kind, no id, an id of another shape. */
export function readHuman(body: string): HumanWire | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const w = parsed as Record<string, unknown>;
  if (w.kind !== HUMAN_KIND || typeof w.id !== "string" || !isHumanLineId(w.id) || typeof w.text !== "string") {
    return null;
  }
  return { id: w.id, text: w.text };
}

/** A line is read as a picture or a file only this long (chatShare.ts
 *  `PARSE_MAX_CHARS`): a longer string is shown as its text. */
const ROOM_LINE_PARSE_MAX_CHARS = 200_000;

/** What a room line shows in the browser: its text. A picture or a file the
 *  app shared travels as text in Only Humans' convention — the browser
 *  shows that line's caption and says what it is; the bytes themselves are
 *  never decoded or drawn here. A line that is not a whole one of those is
 *  text, as the app's rule has it. */
export function roomLineText(body: string): string {
  if (body.length > ROOM_LINE_PARSE_MAX_CHARS) return body;
  const picture = body.startsWith('{"ohimg"');
  if (!picture && !body.startsWith('{"ohfile"')) return body;
  try {
    const j = JSON.parse(body) as { ohimg?: unknown; ohfile?: unknown; t?: unknown } | null;
    const shared = picture ? j?.ohimg : j?.ohfile;
    if (typeof shared !== "object" || shared === null || Array.isArray(shared)) return body;
    const caption = typeof j?.t === "string" ? j.t.trim() : "";
    let note = picture ? "[picture]" : "[file]";
    if (!picture) {
      const name = (shared as { n?: unknown }).n;
      // A name is the sender's text: one line, short, nothing invisible in it.
      const clean = typeof name === "string" ? name.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").slice(0, 80).trim() : "";
      if (clean) note = `[file ${clean}]`;
    }
    return caption ? `${note} ${caption}` : note;
  } catch {
    return body; // not a whole line of that convention — text
  }
}

/** The ids this browser gives what it sends: `prefix<ms>-<n>`, never two
 *  alike in one page (agent_dm.rs `new_call`, human_dm.rs `new_line_id`). */
export class IdMinter {
  private counter = 0;
  constructor(private prefix: string) {}
  next(now: number): string {
    return `${this.prefix}${Math.floor(now)}-${this.counter++}`;
  }
}
