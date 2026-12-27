// The browser's node (lib/browser/node.ts) on a fake hub and a fake clock,
// against fake computers that play the Rust core's own side with the same
// primitives the Rust vectors proved (tests/browser-protocol): a host that
// admits a Join with a KeyDelivery sealed under the account's key, seals
// member lists and room lines under the room key, mints or adopts a direct
// conversation's key by the "lower peer id mints" rule, and signs every
// mailbox item with the key its peer id is made of.
//
// Every rule the node admits by is refused by a test of its own here; the
// paces it keeps (register, join, drain, the 429 pause) are counted on the
// clock; and the last block drives the SITE'S REAL hub routes with the node's
// real transport, so the bytes it writes are the bytes the server verifies.
// No real password, key or account is in this file: the account key is the
// Rust known-answer vector's global key, and every identity is a fixed seed.

import { afterEach, describe, expect, it } from "vitest";
import {
  JOIN_REFUSED,
  KIND,
  RoomCrypto,
  admissionProof,
  b64,
  buildJoin,
  dmRoomHex,
  drainCanonical,
  envelopeKind,
  fromUtf8,
  globalRoomHex,
  hex,
  joinVoucherMessage,
  mailItem,
  openRoomKey,
  parseEnvelope,
  regCanonical,
  sealRoomKey,
  unb64,
  unhex,
  utf8,
  verifyMailItem,
  Hub,
  type DrainAnswer,
  type Envelope,
  type FetchLike,
  type HubAnswer,
  type HubTransport,
  type KeyDeliveryBody,
  type MailItem,
  type MemberInfo,
  type Sealed,
  type SignFn,
} from "@/lib/browser/protocol";
import { ed25519Verify } from "@/lib/browser/ed25519";
import { sha256 } from "@noble/hashes/sha2.js";
import { identityFromSeed, type ChatIdentity } from "@/lib/browser/identity";
import { RETIRED_KEYS_MAX, retiredIn, type RetiredStore } from "@/lib/browser/retired";
import {
  NOT_TAKEN_REPLY,
  ROOM_TOO_LARGE,
  packAgent,
  packHuman,
  readAgent,
  readHuman,
  type AgentWire,
  type HumanWire,
} from "@/lib/browser/deepmulti";
import type { BrowserSession, MachineInfo, SessionTransport } from "@/lib/browser/session";
import {
  ASK_NOT_SENT_NO_CONVERSATION,
  BEHIND_KEY,
  CLOCK_OFF,
  NOT_SENT_NO_CONVERSATION,
  ROOM_MISMATCH,
  RemoteNode,
  TIMING,
  type RemoteNodeDeps,
  type RemoteView,
} from "@/lib/browser/node";
import { LINES_KEPT_MAX, emptyTalk, stopState, waitingForAnswer, withLine, STOP_REACH_MS, type Pane, type Talk } from "@/lib/browser/view";
import { panesFor, type ExtraButton } from "@/lib/browser/draw";
import * as regRoute from "@/app/api/hub/reg/route";
import * as inboxRoute from "@/app/api/hub/inbox/route";
import * as inboxDrainRoute from "@/app/api/hub/inbox/[peerId]/route";
import { MemoryHubStore, setHubStore } from "@/lib/hub-store";
import { makeRig } from "./helpers";

// ---------------------------------------------------------------- the world

/** 2026-12-27T12:00:00Z. */
const T0 = Date.UTC(2026, 11, 27, 12, 0, 0);
/** The Rust known-answer vector's global key — the account's effective key here. */
const GK = unhex("4544e3ed1c48e35f25260764a6c067b1667d098cb28d35a093e4fb70ac090ff0") as Uint8Array;
/** …and so the vector's own room. */
const ROOM = globalRoomHex(GK);
const ROOM_ID = unhex(ROOM) as Uint8Array;
const OWNERSHIP = "DeepMulti-chat-own-v1|";

/** A small deterministic "random" source: never twice the same bytes. */
function prng(seed: number): (length: number) => Uint8Array {
  let state = seed >>> 0;
  return (length: number): Uint8Array => {
    const out = new Uint8Array(length);
    for (let i = 0; i < length; i++) {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      out[i] = (t ^ (t >>> 14)) & 0xff;
    }
    return out;
  };
}

/** The site's mailbox, in memory: what a peer pushes lands in the boxes, and
 *  a drain takes a box's contents once. A scripted status stands in for the
 *  hub's refusals. */
class FakeHub implements HubTransport {
  regs = 0;
  drains = 0;
  /** The pushes the hub TOOK. */
  pushes: MailItem[][] = [];
  /** Every push attempted, with what the hub answered. */
  attempts: { status: number; items: MailItem[] }[] = [];
  regStatus: number | null = null;
  pushStatus: number | null = null;
  drainStatus: number | null = null;
  /** The `Retry-After` a scripted refusal carries, in ms; null: none. */
  regRetryAfterMs: number | null = null;
  pushRetryAfterMs: number | null = null;
  drainRetryAfterMs: number | null = null;
  /** Answer a drain with a 400 AND the clock-off mark (what the real transport answers for it). */
  drainClockOff = false;
  /** How far the site's time is from the device's, as the hub said it on an
   *  answer (its `Date`); null: it did not. */
  siteOffsetMs: number | null = null;
  /** What was asked of the hub, in order; and when the registrations, the
   *  pushes and the drains happened. */
  log: string[] = [];
  regTimes: number[] = [];
  drainTimes: number[] = [];
  pushTimes: number[] = [];
  clock: () => number = () => 0;
  private boxes = new Map<string, MailItem[]>();

  /** The site's time as the real transport would give it: its word plus the time passed since. */
  siteTime(): number | null {
    return this.siteOffsetMs === null ? null : this.clock() + this.siteOffsetMs;
  }
  /** An answer as the real transport gives it: a refusal carries its `Retry-After`. */
  private answerTo(status: number, retryAfterMs: number | null): HubAnswer {
    return { status, retryAfterMs: status === 200 ? null : retryAfterMs };
  }
  async reg(): Promise<HubAnswer> {
    this.regs++;
    this.regTimes.push(this.clock());
    this.log.push("reg");
    return this.answerTo(this.regStatus ?? 200, this.regRetryAfterMs);
  }
  async mailPush(_peerId: string, _pubB64: string, _sign: SignFn, items: MailItem[]): Promise<HubAnswer> {
    this.log.push("push");
    const status = this.pushStatus ?? 200;
    this.attempts.push({ status, items });
    const answer = this.answerTo(status, this.pushRetryAfterMs);
    if (status !== 200) return answer; // refused: nothing is stored
    this.pushes.push(items);
    this.pushTimes.push(this.clock());
    for (const item of items) this.deliver(item);
    return answer;
  }
  async mailDrain(peerId: string): Promise<DrainAnswer> {
    this.drains++;
    this.drainTimes.push(this.clock());
    this.log.push("drain");
    const status = this.drainStatus ?? 200;
    const items = this.boxes.get(peerId) ?? [];
    if (status === 200) this.boxes.set(peerId, []);
    return { ...this.answerTo(status, this.drainRetryAfterMs), items, ...(this.drainClockOff ? { clockOff: true } : {}) };
  }
  /** An item into its recipient's box (the hub's store, last 32 kept). */
  deliver(item: MailItem): void {
    this.deliverTo(item.to, item);
  }
  /** An item into a box it is NOT addressed to (a misdelivery). */
  deliverTo(box: string, item: MailItem): void {
    const list = [...(this.boxes.get(box) ?? []), item];
    this.boxes.set(box, list.slice(-32));
  }
  /** Everything the browser pushed, as envelopes. */
  sent(): Envelope[] {
    return this.pushes.flat().map((item) => parseEnvelope(JSON.parse(item.env_json)) as Envelope);
  }
  sentTo(peer: string): Envelope[] {
    return this.pushes.flat().filter((item) => item.to === peer).map((item) => parseEnvelope(JSON.parse(item.env_json)) as Envelope);
  }
  sentItems(): MailItem[] {
    return this.pushes.flat();
  }
  calls(): number {
    return this.regs + this.drains + this.pushes.length;
  }
}

/** A computer of the account, playing the Rust core's side. */
class Computer {
  readonly identity: ChatIdentity;
  /** The room key when this computer hosts (rooms.rs `become_host`). */
  readonly roomKey: Uint8Array;
  room: RoomCrypto;
  private seq = T0;
  private members: MemberInfo[] = [];
  /** Keys this computer minted for direct conversations, by room hex. */
  private dmKeys = new Map<string, Uint8Array>();

  constructor(
    readonly installationId: string,
    readonly label: string,
    seed: number,
    random: (length: number) => Uint8Array,
  ) {
    this.identity = identityFromSeed(new Uint8Array(32).fill(seed));
    this.roomKey = random(32);
    this.room = new RoomCrypto(ROOM_ID, 1, this.roomKey);
  }
  get peer(): string {
    return this.identity.peerId;
  }
  get signer() {
    return { peerId: this.identity.peerId, publicKeyB64: this.identity.publicKeyB64, sign: this.identity.sign };
  }
  /** agent_dm.rs `ownership_proof_of`: standard base64. */
  proof(): string {
    return Buffer.from(this.identity.sign(utf8(`${OWNERSHIP}${this.installationId}`))).toString("base64");
  }
  machine(overrides: Partial<MachineInfo> = {}): MachineInfo {
    return {
      installationId: this.installationId,
      label: this.label,
      online: true,
      chatPeerId: this.identity.peerId,
      chatPeerProof: this.proof(),
      appVersion: "0.21.0",
      ...overrides,
    };
  }
  mail(hub: FakeHub, to: string, env: Envelope, at: number): void {
    hub.deliver(mailItem(this.signer, to, env, at));
  }
  private next(): number {
    return ++this.seq;
  }
  /** rooms.rs `admit`: the room key sealed for the joiner, with the list. */
  admissionFor(joiner: string, name: string, overrides: Partial<KeyDeliveryBody> = {}): Envelope {
    this.members = [...this.members.filter((m) => m.peer !== joiner), { peer: joiner, name }];
    const list = [...this.members, { peer: this.peer, name: this.label }];
    const kd: KeyDeliveryBody = {
      room_id_hex: ROOM,
      epoch: this.room.epoch,
      key_ct_b64: b64(sealRoomKey(GK, ROOM_ID, this.room.epoch, joiner, this.room.key)),
      members: list,
      ...overrides,
    };
    return { KeyDelivery: kd };
  }
  admit(hub: FakeHub, joiner: string, name: string, at: number, overrides: Partial<KeyDeliveryBody> = {}): void {
    this.mail(hub, joiner, this.admissionFor(joiner, name, overrides), at);
  }
  membersFrame(hub: FakeHub, to: string, at: number, list: MemberInfo[], who: Computer = this): void {
    const frame = who.room.seal(who.peer, this.next(), KIND.members, utf8(JSON.stringify({ members: list })));
    this.mail(hub, to, { Members: { frame } }, at);
  }
  roomLine(hub: FakeHub, to: string, at: number, text: string, who: Computer = this, sender = who.peer): Sealed {
    const frame = who.room.seal(sender, this.next(), KIND.chat, utf8(text));
    this.mail(hub, to, { Chat: { frame } }, at);
    return frame;
  }
  clearFrame(hub: FakeHub, to: string, at: number, who: Computer = this): void {
    const frame = who.room.seal(who.peer, this.next(), KIND.clear, new Uint8Array(0));
    this.mail(hub, to, { Clear: { frame } }, at);
  }
  /** The host's room under the key of `epoch` (crypto.rs: the key that
   *  follows is the number written large) — no frame sent. */
  rekey(epoch: number): Uint8Array {
    const key = new Uint8Array(32).fill(2 + epoch);
    this.room = new RoomCrypto(ROOM_ID, epoch, key);
    return key;
  }
  /** A Rotate frame (rooms.rs `RotationSecret`): sealed by `who` under the key
   *  it holds now, sent by this computer. `nextEpoch` 2 from epoch 1 follows;
   *  anything else does not. */
  rotateFrame(hub: FakeHub, to: string, at: number, nextEpoch = this.room.epoch + 1, who: Computer = this): void {
    const next = new Uint8Array(32).fill(2 + nextEpoch);
    const secret = { room_id_hex: ROOM, next_epoch: nextEpoch, next_key_b64: b64(next) };
    const frame = who.room.seal(who.peer, this.next(), KIND.rotate, utf8(JSON.stringify(secret)));
    this.mail(hub, to, { Rotate: { frame } }, at);
  }
  /** rooms.rs `open_dm`: this computer mints the pair's key and invites. */
  dmHexWith(peer: string): string {
    return dmRoomHex(GK, this.peer, peer);
  }
  dmInvite(hub: FakeHub, to: string, at: number, key = this.dmKeyFor(to)): void {
    this.inviteWith(hub, to, at, this.dmHexWith(to), key);
  }
  /** An invite for ANY conversation, under ANY key this computer names. */
  inviteWith(hub: FakeHub, to: string, at: number, hex: string, key: Uint8Array): void {
    const ct = sealRoomKey(GK, unhex(hex) as Uint8Array, 1, to, key);
    this.mail(hub, to, { DmInvite: { room_id_hex: hex, key_ct_b64: b64(ct) } }, at);
  }
  /** An invite "sealed" any way at all. */
  inviteRaw(hub: FakeHub, to: string, at: number, hex: string, keyCtB64: string): void {
    this.mail(hub, to, { DmInvite: { room_id_hex: hex, key_ct_b64: keyCtB64 } }, at);
  }
  dmKeyFor(peer: string): Uint8Array {
    const hex = this.dmHexWith(peer);
    let key = this.dmKeys.get(hex);
    if (!key) {
      key = this.identity.sign(utf8(`dm-key-${hex}`)).slice(0, 32);
      this.dmKeys.set(hex, key);
    }
    return key;
  }
  adoptDmKey(peer: string, key: Uint8Array): void {
    this.dmKeys.set(this.dmHexWith(peer), key);
  }
  /** Hold a key for a conversation given by its hex. */
  holdKey(hex: string, key: Uint8Array): void {
    this.dmKeys.set(hex, key);
  }
  dmFrame(hub: FakeHub, to: string, at: number, body: string, sender = this.peer): Sealed {
    return this.frameIn(hub, to, at, this.dmHexWith(to), this.dmKeyFor(to), body, sender);
  }
  /** A direct frame in ANY conversation, under ANY key, naming ANY sender. */
  frameIn(hub: FakeHub, to: string, at: number, hex: string, key: Uint8Array, body: string, sender = this.peer): Sealed {
    const crypto = new RoomCrypto(unhex(hex) as Uint8Array, 1, key);
    const frame = crypto.seal(sender, this.next(), KIND.chat, utf8(body));
    this.mail(hub, to, { Chat: { frame } }, at);
    return frame;
  }
  /** Open a frame the browser sent in the pair's conversation. */
  openDmFrame(frame: Sealed): string {
    const key = this.dmKeys.get(frame.room_id_hex);
    if (!key) throw new Error("this computer holds no key for that conversation");
    return fromUtf8(new RoomCrypto(unhex(frame.room_id_hex) as Uint8Array, 1, key).open(frame, KIND.chat));
  }
  /** rooms.rs, the higher id: take the key the lower's invite carries. */
  takeInvite(from: string, invite: { room_id_hex: string; key_ct_b64: string }): void {
    const ct = unb64(invite.key_ct_b64);
    const roomId = unhex(invite.room_id_hex);
    if (!ct || !roomId) throw new Error("not an invite");
    this.dmKeys.set(this.dmHexWith(from), openRoomKey(GK, roomId, 1, this.peer, ct));
  }
  /** A direct frame whose body is an agent's wire shape. */
  dmAgent(hub: FakeHub, to: string, at: number, agent: AgentWire, sender = this.peer): Sealed {
    return this.dmFrame(hub, to, at, packAgent(agent), sender);
  }
  /** A direct frame whose body is a person's line (human_dm.rs). */
  dmHuman(hub: FakeHub, to: string, at: number, human: HumanWire, sender = this.peer): Sealed {
    return this.dmFrame(hub, to, at, packHuman(human), sender);
  }
  /** A direct frame sealed — and not mailed. */
  sealDm(peer: string, body: string, sender = this.peer): Sealed {
    return new RoomCrypto(unhex(this.dmHexWith(peer)) as Uint8Array, 1, this.dmKeyFor(peer)).seal(sender, this.next(), KIND.chat, utf8(body));
  }
  /** A stranger's item in the browser's box: whole, but signed by nobody the browser ever heard of. */
  static strangerItem(random: (length: number) => Uint8Array, to: string, env: Envelope, at: number): MailItem {
    const nobody = identityFromSeed(random(32));
    return mailItem({ peerId: nobody.peerId, publicKeyB64: nobody.publicKeyB64, sign: nobody.sign }, to, env, at);
  }
}

/** Alpha's and Beta's identities are fixed seeds, so "lower" and "higher"
 *  than them are fixed too (rooms.rs compares the base58 TEXT of the ids). */
const peerOfSeed = (seed: number): string => identityFromSeed(new Uint8Array(32).fill(seed)).peerId;
function seedOnSide(of: string, side: "lower" | "higher"): number {
  for (let seed = 1; seed < 200; seed++) {
    const id = peerOfSeed(seed);
    if (side === "lower" ? id < of : id > of) return seed;
  }
  throw new Error("no seed found on that side");
}
/** A browser below Alpha: the LOWER id — it mints their conversation. */
const UNDER_ALPHA = seedOnSide(peerOfSeed(101), "lower");
/** A browser above Alpha: the HIGHER id — Alpha mints; it asks. */
const OVER_ALPHA = seedOnSide(peerOfSeed(101), "higher");
const UNDER_BETA = seedOnSide(peerOfSeed(102), "lower");
const OVER_BETA = seedOnSide(peerOfSeed(102), "higher");

/** The element at `i`, or the test stops here. */
function at<T>(list: readonly T[], index: number): T {
  const value = list[index];
  if (value === undefined) throw new Error(`no element ${index} (of ${list.length})`);
  return value;
}

/** The account's side of a registration of this browser, as a test sets it. */
interface Registering {
  /** What the account answers to it (200 unless said). */
  registerStatus: number | null;
  /** How many times this browser registered on the session. */
  registrations: number;
  /** Run when a registration is made: the account's side of it (it may `setSession`). */
  onRegister: (() => void) | null;
}

interface World extends Registering {
  node: RemoteNode;
  hub: FakeHub;
  browser: ChatIdentity;
  alpha: Computer;
  /** A second computer of the account: a member of the room, never the host. */
  beta: Computer;
  /** A computer of nobody this browser knows: never in the session's list. */
  nobody: Computer;
  random: (length: number) => Uint8Array;
  /** The node's own copy of the account's key (close() wipes it). */
  gk: Uint8Array;
  beacons: { url: string; data: Blob }[];
  session: BrowserSession;
  setSession(next: BrowserSession): void;
  /** Make the session route answer a status with no session. */
  answerWith(status: number): void;
  advance(ms: number): void;
  /** Tick, advance by what the node answers, until `ms` passed. */
  run(ms: number): Promise<void>;
  now(): number;
}

function world(
  opts: { browserSeed?: number; host?: "alpha" | "beta" | null; roomSuffix?: string | null; retired?: RetiredStore } = {},
): World {
  let now = T0;
  const random = prng(7);
  const hub = new FakeHub();
  hub.clock = () => now;
  const browser = identityFromSeed(new Uint8Array(32).fill(opts.browserSeed ?? UNDER_ALPHA));
  const alpha = new Computer("inst-alpha", "Alpha", 101, random);
  const beta = new Computer("inst-beta", "Beta", 102, random);
  const nobody = new Computer("inst-nobody", "Nobody", 103, random);
  const host = opts.host === "beta" ? beta : opts.host === null ? null : alpha;
  // Beta shares the host's room key: a member of the room, not the host.
  beta.room = new RoomCrypto(ROOM_ID, 1, alpha.roomKey);
  const gk = GK.slice();
  const session: BrowserSession = {
    userName: "fleetowner",
    roomSuffix: opts.roomSuffix === undefined ? ROOM.slice(-8) : opts.roomSuffix,
    browser: { peerId: browser.peerId, publicKeyB64: browser.publicKeyB64, name: "fleetowner (browser)", expiresAtMs: T0 + 86_400_000 },
    roomHost: host ? { peerId: host.peer, publicKeyB64: host.identity.publicKeyB64 } : null,
    machines: [alpha.machine(), beta.machine()],
  };
  let answer: { status: number; session: BrowserSession | null } = { status: 200, session };
  const registering: Registering = { registerStatus: null, registrations: 0, onRegister: null };
  const transport: SessionTransport = {
    fetch: async () => answer,
    register: async () => {
      registering.registrations++;
      registering.onRegister?.();
      return registering.registerStatus ?? 200;
    },
  };
  const beacons: { url: string; data: Blob }[] = [];
  const node = new RemoteNode({
    now: () => now,
    identity: browser,
    accountRoom: { effectiveGk: gk, roomHex: ROOM },
    userName: "fleetowner",
    hub,
    session: transport,
    sendBeacon: (url, data) => {
      beacons.push({ url, data });
      return true;
    },
    randomBytes: random,
    ...(opts.retired ? { retired: opts.retired } : {}),
    emit: () => undefined,
  } satisfies RemoteNodeDeps);
  node.adoptSession(session);
  return Object.assign(registering, {
    node,
    hub,
    browser,
    alpha,
    beta,
    nobody,
    random,
    gk,
    beacons,
    session,
    setSession(next: BrowserSession) {
      answer = { status: 200, session: next };
    },
    answerWith(status: number) {
      answer = { status, session: null };
    },
    advance(ms: number) {
      now += ms;
    },
    async run(ms: number) {
      const end = now + ms;
      while (now < end) {
        const wait = await node.tick();
        now += Math.min(Math.max(wait, TIMING.minWaitMs), end - now);
      }
      await node.tick(); // the round at `end` itself
    },
    now: () => now,
  });
}

const view = (w: World): RemoteView => w.node.read();
/** A computer's talk — the empty one until the node made it. */
const talkOf = (w: World, id = "inst-alpha"): Talk => view(w).talks.get(id) ?? emptyTalk();
/** What a pane shows, as "side|name|body". */
const linesOf = (pane: Pane): string[] => {
  const hidden = new Set(pane.cleared);
  return pane.lines.filter((l) => !hidden.has(l.id)).map((l) => `${l.side}|${l.name}|${l.body}`);
};
const roomLines = (w: World): string[] => linesOf(view(w).room);
const privateLines = (w: World, id = "inst-alpha"): string[] => linesOf(talkOf(w, id).private);
const agentLines = (w: World, id = "inst-alpha"): string[] => linesOf(talkOf(w, id).agent);

/** Read everything the box has now (and the session's current word). */
async function settle(w: World): Promise<void> {
  w.node.wake();
  await w.node.tick();
}

/** Let what is queued go out — one push, the sender's pace (4 s) later — and say what went. */
async function flushOut(w: World): Promise<Envelope[]> {
  const before = w.hub.pushes.length;
  w.advance(4_000);
  await w.node.tick();
  return w.hub.pushes
    .slice(before)
    .flat()
    .map((item) => parseEnvelope(JSON.parse(item.env_json)) as Envelope);
}

/** Read, then let anything the node would answer go out: `answers(w)` is then ALL it answered. */
async function readAndAnswer(w: World): Promise<void> {
  await settle(w);
  await flushOut(w);
}

/** Register, mail the Join, have the host admit, and drain: seated. */
async function seat(w: World): Promise<void> {
  await w.node.tick(); // the registration and the first Join
  w.alpha.admit(w.hub, w.browser.peerId, "fleetowner (browser)", w.now());
  w.advance(TIMING.drainActiveMs);
  await w.node.tick();
  expect(view(w).phase).toBe("seated");
}

const ofKind = (envs: Envelope[], kind: string): Envelope[] => envs.filter((e) => envelopeKind(e) === kind);
/** Everything the browser mailed that is not a Join (Joins go on while the seat is waited for). */
const answers = (w: World): Envelope[] => ofKind(w.hub.sent(), "Join").length === w.hub.sent().length ? [] : w.hub.sent().filter((e) => envelopeKind(e) !== "Join");
/** The direct conversation of this browser and a computer, by the core's rule. */
const pairHex = (w: World, computer: Computer): string => dmRoomHex(GK, w.browser.peerId, computer.peer);

/** One character changed at the end of a text. */
const flipLast = (text: string): string => text.slice(0, -1) + (text.endsWith("A") ? "B" : "A");

/** A delivery of `key` at `epoch`, as a host hands a room key to this browser. */
const deliveryOf = (w: World, computer: Computer, key: Uint8Array, epoch: number): Envelope =>
  computer.admissionFor(w.browser.peerId, "fleetowner (browser)", {
    epoch,
    key_ct_b64: b64(sealRoomKey(GK, ROOM_ID, epoch, w.browser.peerId, key)),
  });

describe("the browser's node on the mailbox — the paces it keeps", () => {
  it("registers at the hub first, mails ONE whole signed Join to the host, and registers again every 120 s", async () => {
    const w = world();
    await w.node.tick();
    expect(w.hub.log).toEqual(["reg", "push", "drain"]);
    expect(w.hub.pushes).toHaveLength(1);
    const item = at(at(w.hub.pushes, 0), 0);
    expect(item.to).toBe(w.alpha.peer);
    expect(verifyMailItem(item)).toBe(w.browser.peerId);
    const env = at(w.hub.sent(), 0);
    if (!("Join" in env)) throw new Error("not a Join");
    const join = env.Join;
    expect(join.room_id_hex).toBe(ROOM);
    expect(join.guest_id).toBe(w.browser.peerId);
    expect(join.name).toBe("fleetowner (browser)");
    // The admission proof is this browser's own, for its own nonce…
    expect(b64(admissionProof(GK, w.browser.peerId, unb64(join.guest_nonce_b64)))).toBe(join.guest_proof_b64);
    // …and the voucher is the chat key's signature over THIS join, by the raw key it names.
    if (!join.voucher) throw new Error("no voucher");
    expect(join.voucher.device_pub_key_b64).toBe(w.browser.publicKeyRawB64);
    expect(
      ed25519Verify(
        unb64(join.voucher.sig_b64),
        joinVoucherMessage(ROOM, w.browser.peerId, join.guest_nonce_b64),
        unb64(w.browser.publicKeyRawB64),
      ),
    ).toBe(true);
    await w.run(121_000);
    expect(w.hub.regs).toBe(2);
  });

  it("re-sends the Join every 5 s, twenty-four times at the most, then leaves the host an answer's time and gives up", async () => {
    const w = world();
    await w.run(60_000);
    expect(w.hub.pushTimes.map((t) => t - T0)).toEqual([
      0, 5_000, 10_000, 15_000, 20_000, 25_000, 30_000, 35_000, 40_000, 45_000, 50_000, 55_000, 60_000,
    ]);
    expect(w.hub.sent().every((e) => "Join" in e)).toBe(true);
    expect(view(w).phase).toBe("joining");
    // Two minutes of sends: two whole reads of a computer's list (one every 60 s since 0.22.0).
    await w.run(55_000);
    expect(w.hub.pushes).toHaveLength(24); // t = 115 s: the last went now
    await w.run(119_000);
    expect(view(w).phase).toBe("joining"); // t = 234 s: one second short of the answer's time
    await w.run(1_000);
    expect(view(w).phase).toBe("refused"); // t = 235 s: 115 s + 120 s
    await w.run(120_000);
    expect(w.hub.pushes).toHaveLength(24);
  });

  it("is seated by the host's key delivery, and asks nothing more of the host", async () => {
    const w = world();
    await seat(w);
    // Two Joins: the one at t = 0, and the re-send that fell due at 5 s, before the answer was read at 8 s.
    expect(w.hub.sentTo(w.alpha.peer).map((e) => envelopeKind(e))).toEqual(["Join", "Join"]);
    expect(view(w).machines).toEqual([
      { installationId: "inst-alpha", name: "Alpha", online: true, reachable: true, reason: "" },
      { installationId: "inst-beta", name: "Beta", online: true, reachable: true, reason: "" },
    ]);
    expect(view(w).talks.size).toBe(0); // no computer was picked yet
    await w.run(60_000);
    expect(w.hub.sentTo(w.alpha.peer)).toHaveLength(2);
  });

  it("keeps asking a host that answers 'join refused', remembers its answer, and gives up with it", async () => {
    const w = world();
    await w.node.tick();
    w.alpha.mail(w.hub, w.browser.peerId, { Error: { message: JOIN_REFUSED } }, w.now());
    await w.run(8_000);
    expect(view(w)).toMatchObject({ phase: "joining", joinAnswer: JOIN_REFUSED });
    await w.run(226_000);
    expect(view(w)).toMatchObject({ phase: "joining", joinAnswer: JOIN_REFUSED }); // t = 234 s
    await w.run(1_000);
    expect(view(w)).toMatchObject({ phase: "refused", joinAnswer: JOIN_REFUSED }); // t = 235 s
    expect(ofKind(w.hub.sent(), "Join")).toHaveLength(24);
  });

  it("a host that answers 'room-sealed' is not asked again", async () => {
    const w = world();
    await w.node.tick();
    w.alpha.mail(w.hub, w.browser.peerId, { Error: { message: "room-sealed: the room key was rotated" } }, w.now());
    await settle(w);
    expect(view(w)).toMatchObject({ phase: "sealed", joinAnswer: "room-sealed: the room key was rotated" });
    await w.run(120_000);
    expect(ofKind(w.hub.sent(), "Join")).toHaveLength(1);
  });

  it("'refused' is not the end: the person can have the host asked again from the start", async () => {
    const w = world();
    await w.run(236_000); // 24 sends to 115 s, then the answer's 120 s
    expect(view(w).phase).toBe("refused");
    w.node.retryJoin();
    expect(view(w)).toMatchObject({ phase: "joining", joinAnswer: "" });
    await w.run(1_000);
    expect(ofKind(w.hub.sent(), "Join")).toHaveLength(25); // the twenty-four, and the retry's first
  });

  it("with no host named, nothing is mailed; a host named later is asked", async () => {
    const w = world({ host: null });
    await w.run(31_000);
    expect(w.hub.regs).toBe(1);
    expect(w.hub.pushes).toHaveLength(0);
    w.setSession({ ...w.session, roomHost: { peerId: w.alpha.peer, publicKeyB64: w.alpha.identity.publicKeyB64 } });
    await settle(w);
    expect(ofKind(w.hub.sent(), "Join")).toHaveLength(1);
  });

  it("a host whose session key does not derive its id is not asked, whoever the session says it is", async () => {
    const w = world();
    w.setSession({ ...w.session, roomHost: { peerId: w.alpha.peer, publicKeyB64: w.beta.identity.publicKeyB64 } });
    await settle(w);
    await w.run(60_000);
    expect(w.hub.pushes).toHaveLength(0);
  });

  it("a host the session stops vouching for is not asked again, and cannot seat this browser", async () => {
    const w = world();
    await w.node.tick();
    expect(ofKind(w.hub.sent(), "Join")).toHaveLength(1);
    w.setSession({ ...w.session, machines: [w.beta.machine()] });
    await settle(w);
    await w.run(60_000);
    expect(ofKind(w.hub.sent(), "Join")).toHaveLength(1);
    w.alpha.admit(w.hub, w.browser.peerId, "x", w.now());
    await settle(w);
    expect(view(w).phase).toBe("joining");
  });
});

describe("the browser's node on the mailbox — how often it asks", () => {
  const since = (times: number[]): number[] => times.map((t) => t - T0);

  it("answers the page at least a quarter of a second, however little is left to wait", async () => {
    const w = world();
    await w.node.tick(); // a drain at t = 0: the next is due at 30 s
    w.advance(29_900);
    expect(await w.node.tick()).toBe(TIMING.minWaitMs);
    expect(TIMING.minWaitMs).toBe(250);
  });

  it("a round asked for while one is under way IS that round — never two at once", async () => {
    const browser = identityFromSeed(new Uint8Array(32).fill(UNDER_ALPHA));
    const session: BrowserSession = {
      userName: "fleetowner",
      roomSuffix: null,
      browser: { peerId: browser.peerId, publicKeyB64: browser.publicKeyB64, name: "fleetowner (browser)", expiresAtMs: T0 + 86_400_000 },
      roomHost: null,
      machines: [],
    };
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const calls: string[] = [];
    let now = T0;
    const slow: HubTransport = {
      reg: async () => {
        calls.push("reg");
        await gate; // the hub takes its time
        return { status: 200, retryAfterMs: null };
      },
      mailPush: async () => {
        calls.push("push");
        return { status: 200, retryAfterMs: null };
      },
      mailDrain: async () => {
        calls.push("drain");
        return { status: 200, retryAfterMs: null, items: [] };
      },
    };
    const node = new RemoteNode({
      now: () => now,
      identity: browser,
      accountRoom: { effectiveGk: GK.slice(), roomHex: ROOM },
      userName: "fleetowner",
      hub: slow,
      session: { fetch: async () => ({ status: 200, session }), register: async () => 200 },
      sendBeacon: () => true,
      randomBytes: prng(3),
      emit: () => undefined,
    } satisfies RemoteNodeDeps);
    node.adoptSession(session);
    const first = node.tick();
    const second = node.tick(); // the page woke the node while its round was under way
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toEqual(["reg"]); // one round: not a second registration
    open();
    expect(await first).toBe(30_000);
    expect(await second).toBe(30_000);
    expect(calls).toEqual(["reg", "drain"]);
    now += 30_000;
    await node.tick(); // the next one is a round of its own
    expect(calls).toEqual(["reg", "drain", "drain"]);
  });

  it("drains every 8 s while a conversation is active (here: a seat is waited for)", async () => {
    const w = world();
    await w.run(60_000);
    expect(since(w.hub.drainTimes)).toEqual([0, 8_000, 16_000, 24_000, 32_000, 40_000, 48_000, 56_000]);
  });

  it("drains every 30 s once seated and idle, every 8 s for two minutes after the person acts, then every 30 s again", async () => {
    const w = world();
    await seat(w);
    const seatedAt = w.hub.drainTimes.length;
    await w.run(70_000); // t = 78 s
    expect(since(w.hub.drainTimes.slice(seatedAt))).toEqual([16_000, 46_000, 76_000]);
    expect(w.node.sendRoomText("anyone there?")).toEqual({ ok: true });
    const actedAt = w.hub.drainTimes.length;
    await w.run(200_000);
    const times = w.hub.drainTimes.slice(actedAt);
    const gaps = times.slice(1).map((t, i) => t - at(times, i));
    expect(gaps.slice(0, 12)).toEqual(Array<number>(12).fill(8_000));
    expect(gaps.slice(12)).toEqual([30_000, 30_000]);
  });

  it("a hidden tab is not 'active': it drains every 30 s even while a seat is waited for", async () => {
    const w = world();
    w.node.setVisible(false);
    await w.run(60_000);
    expect(since(w.hub.drainTimes)).toEqual([0, 30_000, 60_000]);
  });

  it("after a 429 nothing is asked of the hub for 30 s — no drain, no push — then everything goes on", async () => {
    const w = world();
    await seat(w);
    w.hub.drainStatus = 429;
    await settle(w); // the 429
    const calls = w.hub.log.length;
    expect(w.node.sendRoomText("held back")).toEqual({ ok: true });
    await w.run(29_000);
    expect(w.hub.log.length).toBe(calls);
    w.hub.drainStatus = null;
    await w.run(1_000);
    expect(w.hub.log.slice(calls)).toEqual(["push", "drain"]);
    expect(w.hub.sentTo(w.alpha.peer).filter((e) => "Chat" in e)).toHaveLength(1);
  });

  it("a 429 on the registration holds everything for 30 s", async () => {
    const w = world();
    w.hub.regStatus = 429;
    await w.node.tick();
    expect(w.hub.log).toEqual(["reg"]);
    await w.run(29_000);
    expect(w.hub.log).toEqual(["reg"]);
    w.hub.regStatus = null;
    await w.run(1_000);
    expect(w.hub.log).toEqual(["reg", "reg", "push", "drain"]);
  });

  it("a 429 on a push puts the mail back, holds everything for 30 s, and the mail then goes out once", async () => {
    const w = world();
    w.hub.pushStatus = 429;
    await w.node.tick();
    expect(w.hub.log).toEqual(["reg", "push"]);
    await w.run(29_000);
    expect(w.hub.log).toEqual(["reg", "push"]);
    w.hub.pushStatus = null;
    await w.run(1_000);
    expect(w.hub.log).toEqual(["reg", "push", "push", "drain"]);
    // The Join that was put back, with the one that fell due meanwhile.
    expect(ofKind(w.hub.sent(), "Join")).toHaveLength(2);
  });

  it("a drain the hub refuses for want of a registration registers again first, and drains 30 s later", async () => {
    const w = world();
    w.hub.drainStatus = 403;
    await w.node.tick();
    expect(w.hub.log).toEqual(["reg", "push", "drain"]);
    await w.run(250);
    expect(w.hub.log.filter((call) => call !== "push")).toEqual(["reg", "drain", "reg"]);
    w.hub.drainStatus = null;
    await w.run(31_000);
    // (The Joins go on in between; what is asked of the hub, in order, without them:)
    expect(w.hub.log.filter((call) => call !== "push")).toEqual(["reg", "drain", "reg", "drain"]);
    expect(w.hub.sent().every((e) => "Join" in e)).toBe(true);
  });

  it("a mailbox that answers nothing is said so, and the sentence goes when it answers again", async () => {
    const w = world();
    await seat(w);
    w.hub.drainStatus = 500;
    await settle(w);
    expect(view(w).problem).toBe("the chat's mailbox answered 500");
    w.hub.drainStatus = 0;
    await settle(w);
    expect(view(w).problem).toBe("the chat's mailbox did not answer");
    w.hub.drainStatus = null;
    await settle(w);
    expect(view(w).problem).toBe("");
  });

  it("pushes keep the sender's pace: one push at a time, 4 s apart, at most 16 items each and 14 a minute", async () => {
    const w = world(); // the browser is the lower id: every line is an invite and a frame
    await seat(w); // two pushes so far: the Join, and its re-send
    for (let i = 0; i < 30; i++) expect(w.node.sendPrivateText("inst-alpha", `line ${i}`)).toEqual({ ok: true });
    await w.run(17_000); // t = 25 s
    expect(w.hub.pushes.slice(2).map((push) => push.length)).toEqual([16, 16, 16, 12]);
    expect(since(w.hub.pushTimes.slice(2))).toEqual([12_000, 16_000, 20_000, 24_000]);
    for (let burst = 0; burst < 3; burst++) {
      for (let i = 0; i < 30; i++) w.node.sendPrivateText("inst-alpha", `burst ${burst} line ${i}`);
      await w.run(16_000);
    }
    // The first push of a line went at t = 12 s: the fourteenth of its minute is the last; the next is at t = 72 s.
    expect(w.hub.pushTimes.filter((t) => t - T0 >= 12_000 && t - T0 < 72_000)).toHaveLength(14);
    expect(w.hub.pushTimes.some((t) => t - T0 === 72_000)).toBe(true);
  });
});

describe("the session's word about the room — a cross-check, and nothing else", () => {
  it("a suffix the browser's OWN room ends with: the node proceeds", async () => {
    const w = world();
    expect(w.session.roomSuffix).toBe(ROOM.slice(-8));
    await w.node.tick();
    expect(view(w).cannotContinue).toBe(false);
    expect(w.hub.regs).toBe(1);
    const env = at(w.hub.sent(), 0);
    expect("Join" in env && env.Join.room_id_hex).toBe(ROOM);
  });

  it("no suffix (no computer of the account is in a room): proceeds, under the room the browser derived", async () => {
    const w = world({ roomSuffix: null });
    await w.node.tick();
    expect(view(w).cannotContinue).toBe(false);
    expect(w.hub.regs).toBe(1);
    const env = at(w.hub.sent(), 0);
    expect("Join" in env && env.Join.room_id_hex).toBe(ROOM);
  });

  it("the suffix of ANOTHER room: the node cannot continue — nothing is registered, joined or sent, and the key is wiped", async () => {
    const w = world({ roomSuffix: "00000000" });
    expect(view(w)).toMatchObject({ cannotContinue: true, problem: ROOM_MISMATCH, phase: "joining", machines: [] });
    await w.run(300_000);
    expect(w.hub.log).toEqual([]);
    expect(Array.from(w.gk).every((byte) => byte === 0)).toBe(true);
  });

  it("a mismatch on a LATER answer stops a seated node for good", async () => {
    const w = world();
    await seat(w);
    w.setSession({ ...w.session, roomSuffix: "ffffffff" });
    await settle(w);
    expect(view(w).cannotContinue).toBe(true);
    expect(Array.from(w.gk).every((byte) => byte === 0)).toBe(true);
    const calls = w.hub.log.length;
    await w.run(120_000);
    expect(w.hub.log.length).toBe(calls);
    expect(w.node.sendRoomText("hello")).toEqual({ ok: false, reason: "the chat is connecting — messages can be sent once it is ready" });
  });

  it("a mismatch INSIDE the re-read behind a registration: the node cannot continue, and the card keeps the room's own sentence", async () => {
    const w = world();
    await seat(w);
    // The record is gone — and behind the registration the account answers with ANOTHER room.
    w.setSession({ ...w.session, browser: null, machines: [] });
    w.onRegister = () => w.setSession({ ...w.session, browser: null, machines: [], roomSuffix: "ffffffff" });
    await settle(w);
    expect(w.registrations).toBe(1);
    expect(view(w)).toMatchObject({ cannotContinue: true, problem: ROOM_MISMATCH, machines: [] });
    expect(Array.from(w.gk).every((byte) => byte === 0)).toBe(true);
  });
});

describe("what the node admits — the mailbox item", () => {
  it("a mailbox item is not looked at unless it is whole, for this browser, and signed by the key that derives its sender", async () => {
    const w = world();
    await w.node.tick();
    const to = w.browser.peerId;
    const sealed: Envelope = { Error: { message: "room-sealed: forged" } };
    const good = mailItem(w.alpha.signer, to, sealed, w.now());
    const changed = (change: Partial<MailItem>): MailItem => ({ ...good, ...change });
    const signedByAlpha = (env: Envelope): MailItem => mailItem(w.alpha.signer, to, env, w.now());
    const frame = w.alpha.room.seal(w.alpha.peer, 1, KIND.chat, utf8("x"));
    const mine: MailItem = mailItem(
      { peerId: w.browser.peerId, publicKeyB64: w.browser.publicKeyB64, sign: w.browser.sign },
      to,
      sealed,
      w.now(),
    );
    // Each item, and the box it is put into: its addressee's — unless it is a misdelivery.
    const bad: { item: MailItem; box?: string }[] = [
      { item: changed({ sig_b64: flipLast(good.sig_b64) }) }, // the signature altered
      { item: changed({ env_json: `${good.env_json} ` }) }, // the envelope altered after it was signed
      { item: changed({ ts_ms: good.ts_ms + 1 }) }, // the time altered
      { item: changed({ from: w.beta.peer }) }, // says Beta; signed by Alpha's key
      // For another — and WHOLE: the host's own item for Beta, validly signed, misdelivered into this browser's box.
      {
        item: mailItem(w.alpha.signer, w.beta.peer, { Error: { message: "room-sealed: for Beta's ears" } }, w.now()),
        box: to,
      },
      { item: Computer.strangerItem(w.random, to, sealed, w.now()) }, // a stranger's: whole, validly signed
      { item: mine }, // this browser's own item, mailed back to it
      { item: signedByAlpha({ Nope: {} } as unknown as Envelope) }, // whole and signed, and no envelope this browser knows
      { item: signedByAlpha({ Chat: { frame: { ...frame, ct_b64: "A".repeat(70 * 1024) } } }) }, // whole and signed, and too big
      { item: signedByAlpha({ Error: { message: "é".repeat(40_000) } }) }, // under the bound in characters, over it in bytes
      {
        item: { to, from: w.alpha.peer, public_key_b64: w.alpha.identity.publicKeyB64, env_json: good.env_json, ts_ms: good.ts_ms, sig_b64: 42 as unknown as string },
      },
    ];
    for (const { item, box } of bad) w.hub.deliverTo(box ?? item.to, item);
    await readAndAnswer(w);
    expect(view(w)).toMatchObject({ phase: "joining", joinAnswer: "", room: { lines: [], cleared: [] } });
    expect(answers(w)).toEqual([]); // nothing of it is answered
    // The same sentence within the bound — in bytes — is the host's own answer.
    const fits = "e".repeat(40_000);
    w.alpha.mail(w.hub, to, { Error: { message: fits } }, w.now());
    await settle(w);
    expect(view(w).joinAnswer).toBe(fits);
  });
});

describe("what the node admits — the seat", () => {
  it("is seated ONLY by a key delivery from the host it asked, and only one sealed for this browser under this account's key", async () => {
    const w = world();
    await w.node.tick(); // the Join is out
    const joiner = w.browser.peerId;
    // Beta: a listed computer with a proving identity — but not the host asked.
    w.beta.admit(w.hub, joiner, "x", w.now());
    // Nobody: a computer the session does not list (it holds the account's key, as anyone with the password does).
    w.nobody.admit(w.hub, joiner, "x", w.now());
    // The host, but sealed for Beta.
    w.alpha.admit(w.hub, joiner, "x", w.now(), {
      key_ct_b64: b64(sealRoomKey(GK, ROOM_ID, 1, w.beta.peer, w.alpha.roomKey)),
    });
    // The host, but the key sealed under ANOTHER account's key.
    w.alpha.admit(w.hub, joiner, "x", w.now(), {
      key_ct_b64: b64(sealRoomKey(w.random(32), ROOM_ID, 1, joiner, w.alpha.roomKey)),
    });
    // The host: no epoch, another room, a ciphertext of another length, a key of no shape.
    w.alpha.admit(w.hub, joiner, "x", w.now(), { epoch: 0 });
    w.alpha.admit(w.hub, joiner, "x", w.now(), { room_id_hex: "00".repeat(16) });
    w.alpha.admit(w.hub, joiner, "x", w.now(), { key_ct_b64: `${b64(sealRoomKey(GK, ROOM_ID, 1, joiner, w.alpha.roomKey))}AA` });
    w.alpha.admit(w.hub, joiner, "x", w.now(), { key_ct_b64: "!!!!" });
    await readAndAnswer(w);
    expect(view(w).phase).toBe("joining");
    expect(answers(w)).toEqual([]); // none of it is answered
    // The host, sealed for this browser: seated.
    w.alpha.admit(w.hub, joiner, "fleetowner (browser)", w.now());
    await settle(w);
    expect(view(w).phase).toBe("seated");
    expect(view(w).room.lines).toEqual([]);
  });

  it("a host the session lists WITHOUT a proving chat identity cannot seat this browser", async () => {
    const w = world();
    await w.node.tick();
    // The session's word about Alpha goes bad: a proof another identity made.
    w.setSession({ ...w.session, machines: [w.alpha.machine({ chatPeerProof: w.beta.proof() }), w.beta.machine()] });
    await settle(w);
    expect(view(w).machines.map((m) => [m.name, m.reachable])).toEqual([
      ["Alpha", false],
      ["Beta", true],
    ]);
    await settle(w);
    w.alpha.admit(w.hub, w.browser.peerId, "x", w.now());
    await settle(w);
    expect(view(w).phase).toBe("joining");
  });
});

// ------------------------------------------------- what arrives, frame by frame

const frameOf = (env: Envelope): Sealed => {
  if (!("Chat" in env)) throw new Error(`not a Chat frame: ${envelopeKind(env)}`);
  return env.Chat.frame;
};
const inviteOf = (env: Envelope): { room_id_hex: string; key_ct_b64: string } => {
  if (!("DmInvite" in env)) throw new Error(`not an invite: ${envelopeKind(env)}`);
  return env.DmInvite;
};
const errorOf = (env: Envelope): string => {
  if (!("Error" in env)) throw new Error(`not an Error: ${envelopeKind(env)}`);
  return env.Error.message;
};

describe("what the node admits — the room's frames", () => {
  it("a room line is shown once: under the room key, from the peer it names", async () => {
    const w = world();
    await seat(w);
    const me = w.browser.peerId;
    const frame = w.alpha.roomLine(w.hub, me, w.now(), "good morning");
    // The hub hands the same item over again (a drain the browser never finished): not a second line.
    w.hub.deliver(mailItem(w.alpha.signer, me, { Chat: { frame } }, w.now()));
    await settle(w);
    expect(roomLines(w)).toEqual(["them|Alpha|good morning"]);
    // A picture sent from the app is not fetched here: its caption is the line.
    w.alpha.roomLine(w.hub, me, w.now(), JSON.stringify({ ohimg: { d: "AAAA" }, t: "the shed" }));
    await settle(w);
    expect(roomLines(w)).toEqual(["them|Alpha|good morning", "them|Alpha|[picture] the shed"]);
  });

  it("a room frame is shown only under the room key AND from the peer it names", async () => {
    const w = world();
    await seat(w);
    const me = w.browser.peerId;
    // Not under the room key: a computer of nobody; Beta with a key of its own.
    w.nobody.roomLine(w.hub, me, w.now(), "forged");
    const betaKey = w.beta.room.key;
    w.beta.room = new RoomCrypto(ROOM_ID, 1, w.random(32));
    w.beta.roomLine(w.hub, me, w.now(), "not the key");
    w.beta.room = new RoomCrypto(ROOM_ID, 1, betaKey);
    // Under the room key, but naming another peer as its sender: Alpha's frame saying Beta sent it, then this browser.
    w.alpha.roomLine(w.hub, me, w.now(), "as Beta", w.alpha, w.beta.peer);
    w.alpha.roomLine(w.hub, me, w.now(), "as the browser", w.alpha, me);
    // A ciphertext of another shape.
    const odd = w.alpha.room.seal(w.alpha.peer, 900, KIND.chat, utf8("odd"));
    w.alpha.mail(w.hub, me, { Chat: { frame: { ...odd, ct_b64: `${odd.ct_b64}AAAA` } } }, w.now());
    await readAndAnswer(w);
    expect(roomLines(w)).toEqual([]);
    expect(answers(w)).toEqual([]); // none of it is answered
    // Under the room key, naming its sender: shown — by whichever member sent it.
    w.beta.roomLine(w.hub, me, w.now(), "Beta was first");
    await settle(w);
    expect(roomLines(w)).toEqual(["them|Beta|Beta was first"]);
  });

  it("a frame of an epoch this browser does not hold asks the host again (at most every 15 s) and shows once the key came", async () => {
    const w = world();
    await seat(w);
    const me = w.browser.peerId;
    w.alpha.rekey(2); // the host rotated; this browser never got the word
    const joins = ofKind(w.hub.sent(), "Join").length;
    w.alpha.roomLine(w.hub, me, w.now(), "after the rotation");
    await readAndAnswer(w);
    expect(roomLines(w)).toEqual([]); // not under the key this browser holds
    expect(ofKind(w.hub.sent(), "Join")).toHaveLength(joins + 1); // the host is asked again
    w.alpha.roomLine(w.hub, me, w.now(), "still after");
    await readAndAnswer(w);
    expect(ofKind(w.hub.sent(), "Join")).toHaveLength(joins + 1); // not more often than every 15 s
    w.advance(8_000);
    w.alpha.roomLine(w.hub, me, w.now(), "and again");
    await readAndAnswer(w);
    expect(ofKind(w.hub.sent(), "Join")).toHaveLength(joins + 2);
    // The host answers with the key of epoch 2: adopted; what is sent under it shows from now on.
    w.alpha.admit(w.hub, me, "fleetowner (browser)", w.now());
    await settle(w);
    w.alpha.roomLine(w.hub, me, w.now(), "now it shows");
    await settle(w);
    expect(roomLines(w)).toEqual(["them|Alpha|now it shows"]);
  });

  it("a rotation the mailbox WITHHOLDS: this browser asks the host for the key — and once two asks went unanswered, the room's box is closed and says why: nothing more is sealed under the old key", async () => {
    const w = world();
    await seat(w);
    const me = w.browser.peerId;
    const behind = "the room's key changed and the host did not answer this browser's asks for it — nothing is sent to the room until it does";
    w.alpha.rekey(2); // the host rotated; the Rotate never reached this browser
    const joins = ofKind(w.hub.sent(), "Join").length;
    w.alpha.roomLine(w.hub, me, w.now(), "after the rotation");
    await readAndAnswer(w);
    expect(ofKind(w.hub.sent(), "Join")).toHaveLength(joins + 1); // asked for the key
    expect(view(w).phase).toBe("seated"); // one ask out: not known unanswered
    expect(w.node.sendRoomText("still under the old key")).toEqual({ ok: true });
    // Fifteen seconds on, another frame of the new epoch: asked again — the box open until THAT is known unanswered too.
    w.advance(TIMING.resyncGapMs);
    w.alpha.roomLine(w.hub, me, w.now(), "still after");
    await readAndAnswer(w);
    expect(ofKind(w.hub.sent(), "Join")).toHaveLength(joins + 2);
    expect(view(w).phase).toBe("seated");
    // Fifteen seconds more: two asks went unanswered — closed, and said.
    w.advance(TIMING.resyncGapMs);
    w.alpha.roomLine(w.hub, me, w.now(), "and again");
    await readAndAnswer(w);
    expect(view(w).phase).toBe("behind");
    expect(w.node.sendRoomText("nothing under the old key")).toEqual({ ok: false, reason: behind });
    const room = at(panesFor(view(w), w.node, "room", w.now(), nobodyActed), 0);
    expect([room.canSend, room.note, room.extra]).toEqual([false, behind, undefined]);
    expect(room.send("nothing")).toEqual({ ok: false, reason: behind });
    expect(roomLines(w)).toEqual(["you||still under the old key"]); // nothing under the new key showed, nothing else was sent
    // Asked all the same, at the resync's pace — the way out.
    w.advance(TIMING.resyncGapMs);
    w.alpha.roomLine(w.hub, me, w.now(), "once more");
    await readAndAnswer(w);
    expect(ofKind(w.hub.sent(), "Join")).toHaveLength(joins + 4);
    expect(view(w).phase).toBe("behind");
    // The host answers at last: the key taken, the box open, and what is sent under the new key shows.
    w.alpha.admit(w.hub, me, "fleetowner (browser)", w.now());
    await settle(w);
    expect(view(w).phase).toBe("seated");
    expect(at(panesFor(view(w), w.node, "room", w.now(), nobodyActed), 0)).toMatchObject({ canSend: true, note: null });
    w.alpha.roomLine(w.hub, me, w.now(), "now it shows");
    await settle(w);
    expect(roomLines(w).at(-1)).toBe("them|Alpha|now it shows");
    expect(w.node.sendRoomText("under the new key")).toEqual({ ok: true });
  });

  it("…and by TIME, in a quiet room: one frame of the newer epoch, one ask — and thirty seconds after it, no key, the box is closed until the key comes", async () => {
    expect(TIMING.keyWaitMs).toBe(2 * TIMING.resyncGapMs); // two gaps
    const w = world();
    await seat(w);
    const me = w.browser.peerId;
    const before = ofKind(w.hub.sent(), "Join").length;
    w.alpha.rekey(2); // the host rotated; the Rotate never reached this browser
    w.alpha.roomLine(w.hub, me, w.now(), "after the rotation");
    await settle(w); // t = 8 s: asked for the key
    expect(view(w).phase).toBe("seated");
    await w.run(TIMING.keyWaitMs - 1); // a quiet room: no other frame, no answer
    expect(view(w).phase).toBe("seated");
    expect(ofKind(w.hub.sent(), "Join")).toHaveLength(before + 1);
    await w.run(1); // thirty seconds after the frame
    expect(view(w).phase).toBe("behind");
    expect(w.node.sendRoomText("nothing under the old key")).toEqual({ ok: false, reason: BEHIND_KEY });
    expect(ofKind(w.hub.sent(), "Join")).toHaveLength(before + 1); // nothing more came to ask over
    // The host answers: open again.
    w.alpha.admit(w.hub, me, "fleetowner (browser)", w.now());
    await settle(w);
    expect(view(w).phase).toBe("seated");
    w.alpha.roomLine(w.hub, me, w.now(), "now it shows");
    await settle(w);
    expect(roomLines(w).at(-1)).toBe("them|Alpha|now it shows");
  });

  it("the host's word that the key held IS the room's — the same key handed over again — opens a box that was closed: no key was ahead", async () => {
    const w = world();
    await seat(w);
    const me = w.browser.peerId;
    // A frame of a newer epoch (someone sealing under a key of their own): thirty seconds, no key from the host — closed.
    const stray = new RoomCrypto(ROOM_ID, 2, w.random(32)).seal(w.alpha.peer, 7, KIND.chat, utf8("a frame of a newer epoch"));
    w.alpha.mail(w.hub, me, { Chat: { frame: stray } }, w.now());
    await settle(w);
    await w.run(TIMING.keyWaitMs);
    expect(view(w).phase).toBe("behind");
    // The host answers its ask with the key this browser holds: the room's, it says — open again, and nothing changed.
    w.alpha.admit(w.hub, me, "fleetowner (browser)", w.now());
    await settle(w);
    expect(view(w).phase).toBe("seated");
    expect(w.node.sendRoomText("the key was the room's")).toEqual({ ok: true });
    w.alpha.roomLine(w.hub, me, w.now(), "still the first key");
    await settle(w);
    expect(roomLines(w).at(-1)).toBe("them|Alpha|still the first key");
  });

  it("a Rotate that comes LATE opens it too: the key arrived by it", async () => {
    const w = world();
    await seat(w);
    const me = w.browser.peerId;
    // The host rotated; a frame under the new key is read before the Rotate itself.
    const second = new Uint8Array(32).fill(4);
    const frame = new RoomCrypto(ROOM_ID, 2, second).seal(w.alpha.peer, 7, KIND.chat, utf8("under the second key"));
    w.alpha.mail(w.hub, me, { Chat: { frame } }, w.now());
    await settle(w);
    await w.run(TIMING.keyWaitMs);
    expect(view(w).phase).toBe("behind");
    // The Rotate itself — sealed under the key of epoch 1, as a rotation is: taken, and the key with it.
    w.alpha.rotateFrame(w.hub, me, w.now(), 2);
    await settle(w);
    expect(view(w).phase).toBe("seated");
    w.alpha.rekey(2);
    w.alpha.roomLine(w.hub, me, w.now(), "now under the second key");
    await settle(w);
    expect(roomLines(w).at(-1)).toBe("them|Alpha|now under the second key");
  });

  it("the same key at a NEWER epoch is taken with the epoch — as the core takes it — and opens a box that was closed", async () => {
    const w = world();
    await seat(w);
    const me = w.browser.peerId;
    const key = w.alpha.room.key;
    // The room moved on an epoch under the same key; this browser reads a frame of it before the host's word.
    const frame = new RoomCrypto(ROOM_ID, 2, key).seal(w.alpha.peer, 7, KIND.chat, utf8("under the second epoch"));
    w.alpha.mail(w.hub, me, { Chat: { frame } }, w.now());
    await settle(w);
    await w.run(TIMING.keyWaitMs);
    expect(view(w).phase).toBe("behind");
    // The host's word: the key held, at epoch 2 — taken with the epoch, and what is sent under it shows.
    w.alpha.room = new RoomCrypto(ROOM_ID, 2, key);
    w.alpha.admit(w.hub, me, "fleetowner (browser)", w.now());
    await settle(w);
    expect(view(w).phase).toBe("seated");
    w.alpha.roomLine(w.hub, me, w.now(), "now under the second epoch");
    await settle(w);
    expect(roomLines(w).at(-1)).toBe("them|Alpha|now under the second epoch");
  });

  it("whose word counts: a frame of a newer epoch from a STRANGER asks the host and closes nothing — from a computer of the account it is the room's", async () => {
    const w = world();
    await seat(w);
    const me = w.browser.peerId;
    const joins = ofKind(w.hub.sent(), "Join").length;
    w.nobody.room = new RoomCrypto(ROOM_ID, 5, w.random(32));
    w.nobody.roomLine(w.hub, me, w.now(), "a stranger's newer epoch");
    await settle(w);
    await flushOut(w); // the ask is out
    expect(ofKind(w.hub.sent(), "Join")).toHaveLength(joins + 1);
    await w.run(TIMING.keyWaitMs);
    expect(view(w).phase).toBe("seated"); // a stranger's word is not the room's
    expect(w.node.sendRoomText("nothing was said")).toEqual({ ok: true });
    w.beta.room = new RoomCrypto(ROOM_ID, 6, w.random(32));
    w.beta.roomLine(w.hub, me, w.now(), "Beta's newer epoch");
    await settle(w);
    expect(view(w).phase).toBe("seated");
    await w.run(TIMING.keyWaitMs);
    expect(view(w).phase).toBe("behind"); // a computer of the account, at an epoch this browser does not hold: the room's
  });

  it("the host CRASHED and founded the room again under another key, at a lower epoch, with no Leave: its own line, which this browser cannot open, has it ask — no answer, the box is closed; answered, it sits under the new key", async () => {
    const w = world();
    await seat(w);
    const me = w.browser.peerId;
    w.alpha.rotateFrame(w.hub, me, w.now(), 2);
    await settle(w);
    w.alpha.rekey(2); // seated on the second key, at epoch 2
    // The host founds the room again: a third key, at epoch 1. No Leave; the session still names it.
    const third = w.random(32);
    w.alpha.room = new RoomCrypto(ROOM_ID, 1, third);
    const joins = ofKind(w.hub.sent(), "Join").length;
    w.alpha.roomLine(w.hub, me, w.now(), "under the third key"); // the host's own line, under a key this browser does not hold
    await readAndAnswer(w);
    expect(ofKind(w.hub.sent(), "Join")).toHaveLength(joins + 1); // asked for the key
    expect(view(w).phase).toBe("seated");
    await w.run(TIMING.keyWaitMs); // no answer for thirty seconds: the key held is not the room's — closed
    expect(view(w).phase).toBe("behind");
    expect(w.node.sendRoomText("not under the dead key")).toEqual({ ok: false, reason: BEHIND_KEY });
    // The host's answer: the third key, at ITS epoch — taken, and the box open.
    w.alpha.admit(w.hub, me, "fleetowner (browser)", w.now());
    await settle(w);
    expect(view(w).phase).toBe("seated");
    w.alpha.roomLine(w.hub, me, w.now(), "under the third key, seated");
    await settle(w);
    expect(roomLines(w).at(-1)).toBe("them|Alpha|under the third key, seated");
  });

  it("the host's record LAPSED and the session names it again: asked for the key — and asked is all: no box closes on suspicion; the key held, nothing changes; another key, that one, at whatever epoch", async () => {
    const w = world();
    await seat(w);
    const me = w.browser.peerId;
    // The record lives 300 s: the session names no host. Seated all the same.
    w.setSession({ ...w.session, roomHost: null });
    await settle(w);
    expect(view(w)).toMatchObject({ phase: "seated", hostNamed: false });
    // Named again — the same host, its room as it was: asked once.
    const joins = ofKind(w.hub.sent(), "Join").length;
    w.setSession(w.session);
    await settle(w);
    await flushOut(w);
    expect(ofKind(w.hub.sent(), "Join")).toHaveLength(joins + 1);
    // No answer for thirty seconds: nothing said the key is not the room's — the asking alone closes no box, and asks no more.
    await w.run(TIMING.keyWaitMs);
    expect(view(w)).toMatchObject({ phase: "seated", hostNamed: true });
    expect(ofKind(w.hub.sent(), "Join")).toHaveLength(joins + 1);
    // The answer is the key held: nothing changes.
    w.alpha.admit(w.hub, me, "fleetowner (browser)", w.now());
    await settle(w);
    expect(view(w).phase).toBe("seated");
    // The second time, the host founded the room again under another key, at a lower epoch: the answer seats this browser under it.
    w.setSession({ ...w.session, roomHost: null });
    await settle(w);
    const third = w.random(32);
    w.alpha.room = new RoomCrypto(ROOM_ID, 1, third);
    w.setSession(w.session);
    await settle(w);
    await flushOut(w);
    expect(ofKind(w.hub.sent(), "Join")).toHaveLength(joins + 2);
    w.alpha.admit(w.hub, me, "fleetowner (browser)", w.now());
    await settle(w);
    expect(view(w).phase).toBe("seated");
    w.alpha.roomLine(w.hub, me, w.now(), "under the third key");
    await settle(w);
    expect(roomLines(w).at(-1)).toBe("them|Alpha|under the third key");
  });

  it("…or the host's member list, under another key at the same epoch: asked just the same", async () => {
    const w = world();
    await seat(w);
    const me = w.browser.peerId;
    const joins = ofKind(w.hub.sent(), "Join").length;
    w.alpha.room = new RoomCrypto(ROOM_ID, 1, w.random(32)); // the host founded the room again: its list goes out under the new key
    w.alpha.membersFrame(w.hub, me, w.now(), [{ peer: w.alpha.peer, name: "Alpha" }]);
    await readAndAnswer(w);
    expect(ofKind(w.hub.sent(), "Join")).toHaveLength(joins + 1);
  });

  it("the seat's end ends its wait too: a host that leaves while the key is waited for is left at that — no box is closed for a seat that is gone", async () => {
    const w = world();
    await seat(w);
    const me = w.browser.peerId;
    w.alpha.rekey(2);
    w.alpha.roomLine(w.hub, me, w.now(), "after the rotation");
    await settle(w); // the key is waited for
    w.alpha.mail(w.hub, me, { Leave: { room_id_hex: ROOM } }, w.now());
    await settle(w);
    expect(view(w)).toMatchObject({ phase: "joining", joinAnswer: "the host left" });
    await w.run(TIMING.keyWaitMs);
    expect(view(w).phase).toBe("joining");
  });

  it("and the page is woken for the deadline — not left to the drain's pace", async () => {
    const w = world();
    await seat(w);
    const me = w.browser.peerId;
    w.advance(10_000); // t = 18 s
    w.node.pick("inst-alpha"); // a conversation is active from now: a drain every 8 s
    w.alpha.rekey(2);
    w.alpha.roomLine(w.hub, me, w.now(), "after the rotation");
    // The drain at 18 s reads the frame (the seat's wait kept the pace active): the box closes at 48 s if no key comes; the drains since: 26, 34, 42.
    await w.run(3 * TIMING.drainActiveMs);
    expect(view(w).phase).toBe("seated");
    expect(await w.node.tick()).toBe(TIMING.keyWaitMs - 3 * TIMING.drainActiveMs); // six seconds to the deadline, not eight to the next drain
  });

  it("the member list and a rotation are taken from the host alone", async () => {
    const w = world();
    await seat(w);
    const me = w.browser.peerId;
    // Beta — a member holding the key — sends a list that renames Alpha; and Alpha sends one naming Beta as its sender.
    w.beta.membersFrame(w.hub, me, w.now(), [{ peer: w.alpha.peer, name: "Mallory" }]);
    w.alpha.membersFrame(w.hub, me, w.now(), [{ peer: w.alpha.peer, name: "Mallory" }], w.beta);
    await settle(w);
    w.alpha.roomLine(w.hub, me, w.now(), "still Alpha");
    await settle(w);
    expect(roomLines(w)).toEqual(["them|Alpha|still Alpha"]);
    // The host's list: taken.
    w.alpha.membersFrame(w.hub, me, w.now(), [
      { peer: w.alpha.peer, name: "Alpha One" },
      { peer: w.beta.peer, name: "Bernard" },
    ]);
    await settle(w);
    w.alpha.roomLine(w.hub, me, w.now(), "renamed");
    await settle(w);
    expect(roomLines(w)).toEqual(["them|Alpha|still Alpha", "them|Alpha One|renamed"]);
    // A rotation from Beta (a member, not the host): not taken — the room's key still opens.
    w.alpha.rotateFrame(w.hub, me, w.now(), 2, w.beta);
    await settle(w);
    w.alpha.roomLine(w.hub, me, w.now(), "under the first key");
    await settle(w);
    expect(at(roomLines(w), 2)).toBe("them|Alpha One|under the first key");
    // From the host, but skipping an epoch, or naming another room: not taken.
    w.alpha.rotateFrame(w.hub, me, w.now(), 3);
    const elsewhere = w.alpha.room.seal(
      w.alpha.peer,
      901,
      KIND.rotate,
      utf8(JSON.stringify({ room_id_hex: "00".repeat(16), next_epoch: 2, next_key_b64: b64(w.random(32)) })),
    );
    w.alpha.mail(w.hub, me, { Rotate: { frame: elsewhere } }, w.now());
    await settle(w);
    w.alpha.roomLine(w.hub, me, w.now(), "still the first key");
    await settle(w);
    expect(at(roomLines(w), 3)).toBe("them|Alpha One|still the first key");
    // From the host, to the epoch that follows: taken.
    w.alpha.rotateFrame(w.hub, me, w.now(), 2);
    await settle(w);
    w.alpha.rekey(2);
    w.alpha.roomLine(w.hub, me, w.now(), "under the second key");
    await settle(w);
    expect(at(roomLines(w), 4)).toBe("them|Alpha One|under the second key");
  });

  it("a member may ask that the room's history be wiped — under the room key; nobody else's Clear counts", async () => {
    const w = world();
    await seat(w);
    const me = w.browser.peerId;
    w.alpha.roomLine(w.hub, me, w.now(), "one");
    await settle(w);
    w.nobody.clearFrame(w.hub, me, w.now());
    const betaKey = w.beta.room.key;
    w.beta.room = new RoomCrypto(ROOM_ID, 1, w.random(32));
    w.beta.clearFrame(w.hub, me, w.now());
    w.beta.room = new RoomCrypto(ROOM_ID, 1, betaKey);
    await settle(w);
    expect(roomLines(w)).toEqual(["them|Alpha|one"]);
    w.beta.clearFrame(w.hub, me, w.now()); // Beta is a member: its Clear counts
    await settle(w);
    expect(roomLines(w)).toEqual([]);
    expect(view(w).room.cleared).toHaveLength(1);
    w.alpha.roomLine(w.hub, me, w.now(), "two"); // a line that arrives afterwards shows
    await settle(w);
    expect(roomLines(w)).toEqual(["them|Alpha|two"]);
  });

  it("a computer's lines are shown at the most 120 in ten minutes: one gone wrong cannot flood the pane", async () => {
    const w = world();
    await seat(w);
    const me = w.browser.peerId;
    for (let batch = 0; batch < 4; batch++) {
      for (let i = 0; i < 30; i++) w.alpha.roomLine(w.hub, me, w.now(), `line ${batch * 30 + i}`); // a box keeps 32: by the drainful
      await settle(w);
    }
    expect(roomLines(w)).toHaveLength(120);
    w.alpha.roomLine(w.hub, me, w.now(), "the hundred and twenty-first");
    await settle(w);
    expect(roomLines(w)).toHaveLength(120);
    // Ten minutes on, the window has moved on.
    w.advance(10 * 60_000 + 1_000);
    w.alpha.roomLine(w.hub, me, w.now(), "later");
    await settle(w);
    expect(roomLines(w)).toHaveLength(121);
    expect(at(roomLines(w), 120)).toBe("them|Alpha|later");
  });

  it("the host leaving unseats this browser, and the session's next word has it ask again; a member leaving drops it from the list", async () => {
    const w = world();
    await seat(w);
    const me = w.browser.peerId;
    w.alpha.membersFrame(w.hub, me, w.now(), [
      { peer: w.alpha.peer, name: "Alpha" },
      { peer: w.beta.peer, name: "Beta" },
    ]);
    await settle(w);
    const recipients = async (): Promise<string[]> => {
      const before = w.hub.pushes.length;
      expect(w.node.sendRoomText("to the members")).toEqual({ ok: true });
      w.advance(4_000);
      await w.node.tick();
      return w.hub.pushes.slice(before).flat().map((item) => item.to);
    };
    expect(await recipients()).toEqual([w.alpha.peer, w.beta.peer]);
    w.beta.mail(w.hub, me, { Leave: { room_id_hex: ROOM } }, w.now());
    await settle(w);
    expect(await recipients()).toEqual([w.alpha.peer]);
    w.alpha.mail(w.hub, me, { Leave: { room_id_hex: ROOM } }, w.now());
    await settle(w);
    expect(view(w)).toMatchObject({ phase: "joining", joinAnswer: "the host left" });
    expect(w.node.sendRoomText("nobody home")).toEqual({ ok: false, reason: "the chat is connecting — messages can be sent once it is ready" });
    const joins = ofKind(w.hub.sent(), "Join").length;
    await settle(w); // the session still names Alpha: asked again
    await flushOut(w);
    expect(ofKind(w.hub.sent(), "Join")).toHaveLength(joins + 1);
  });
});

describe("what the node admits — direct frames", () => {
  it("counts only from a listed computer with a proving identity, in the pair's OWN conversation, naming that computer, whole, once", async () => {
    const w = world(); // the lower id: it mints
    await seat(w);
    const me = w.browser.peerId;
    const hex = pairHex(w, w.alpha);
    expect(w.node.sendPrivateText("inst-alpha", "open")).toEqual({ ok: true });
    const opened = await flushOut(w);
    const ourInvite = inviteOf(at(opened, 0));
    // The conversation's key as this browser minted it (what Alpha reads off the invite).
    const ourKey = openRoomKey(GK, unhex(hex) as Uint8Array, 1, w.alpha.peer, unb64(ourInvite.key_ct_b64));
    w.alpha.takeInvite(me, ourInvite);
    // A computer the session does not list, in a conversation it made with this browser.
    w.nobody.dmHuman(w.hub, me, w.now(), { id: "humandm-1-1", text: "from nobody" });
    // Beta — listed — in the Alpha pair (not ITS pair with this browser), under the right key, naming itself.
    w.beta.holdKey(hex, ourKey);
    w.beta.frameIn(w.hub, me, w.now(), hex, ourKey, packHuman({ id: "humandm-1-2", text: "wrong pair" }), w.beta.peer);
    // Alpha's frame in the pair under the pair's key, naming Beta as its sender.
    w.alpha.dmHuman(w.hub, me, w.now(), { id: "humandm-1-3", text: "as Beta" }, w.beta.peer);
    // Alpha's frame under a key of its own (the higher id mints nothing).
    w.alpha.adoptDmKey(me, w.random(32));
    w.alpha.dmHuman(w.hub, me, w.now(), { id: "humandm-1-4", text: "another key" });
    w.alpha.takeInvite(me, ourInvite); // under the right key again:
    // oversized, though otherwise whole — a line longer than a direct frame may be…
    const huge = w.alpha.sealDm(me, packHuman({ id: "humandm-1-5", text: "y".repeat(40_000) }));
    expect(huge.ct_b64.length).toBeGreaterThan(64 * 1024);
    w.alpha.mail(w.hub, me, { Chat: { frame: huge } }, w.now());
    // Of another shape.
    const good = w.alpha.sealDm(me, packHuman({ id: "humandm-1-6", text: "the right key" }));
    w.alpha.mail(w.hub, me, { Chat: { frame: { ...good, ct_b64: `${good.ct_b64}AA` } } }, w.now());
    await readAndAnswer(w);
    expect(privateLines(w)).toEqual(["you||open"]);
    // One thing was answered: the invite handed back for the frame under another key. Nothing else.
    expect(answers(w).slice(2).map(envelopeKind)).toEqual(["DmInvite"]);
    // The same frame, whole: shown — once, however often the hub hands it over.
    w.alpha.mail(w.hub, me, { Chat: { frame: good } }, w.now());
    w.alpha.mail(w.hub, me, { Chat: { frame: good } }, w.now());
    await settle(w);
    expect(privateLines(w)).toEqual(["you||open", "them|Alpha|the right key"]); // under the computer's name, as the app's pane labels it
  });

  it("while the computers are NOT known, the list vouches for NOBODY: a direct frame of theirs is not admitted — nor the host's key, list or rotation — and all is taken again once the account answers", async () => {
    const w = world(); // the lower id: it mints
    await seat(w);
    const me = w.browser.peerId;
    expect(w.node.sendPrivateText("inst-alpha", "open")).toEqual({ ok: true });
    const opened = await flushOut(w);
    w.alpha.takeInvite(me, inviteOf(at(opened, 0)));
    w.alpha.dmHuman(w.hub, me, w.now(), { id: "humandm-3-1", text: "before" });
    await settle(w);
    expect(privateLines(w)).toEqual(["you||open", "them|Alpha|before"]);
    // Three failed asks of the account in a row: its computers are not known, their boxes closed.
    w.answerWith(500);
    await settle(w);
    w.advance(30_000);
    await settle(w);
    w.advance(30_000);
    await settle(w);
    expect(view(w).machines.map((m) => m.reachable)).toEqual([false, false]);
    // A direct frame of Alpha's, whole and under the pair's key; the host's member list, renaming itself; the host's rotation: none taken.
    w.alpha.dmHuman(w.hub, me, w.now(), { id: "humandm-3-2", text: "while unknown" });
    w.alpha.membersFrame(w.hub, me, w.now(), [{ peer: w.alpha.peer, name: "Mallory" }]);
    w.alpha.rotateFrame(w.hub, me, w.now(), 2);
    await readAndAnswer(w);
    expect(privateLines(w)).toEqual(["you||open", "them|Alpha|before"]);
    expect(answers(w).slice(2)).toEqual([]); // nothing answered, and nothing asked for a key
    w.alpha.roomLine(w.hub, me, w.now(), "still the first key, still Alpha");
    await settle(w);
    expect(roomLines(w).at(-1)).toBe("them|Alpha|still the first key, still Alpha");
    // The account answers: known again — and a frame of theirs is admitted again.
    w.setSession(w.session);
    await settle(w);
    expect(view(w).machines.map((m) => m.reachable)).toEqual([true, true]);
    w.alpha.dmHuman(w.hub, me, w.now(), { id: "humandm-3-3", text: "after" });
    await settle(w);
    expect(privateLines(w)).toEqual(["you||open", "them|Alpha|before", "them|Alpha|after"]);
  });

  it("a computer the session lists WITHOUT a PROVING chat identity — a proof of the right shape that verifies as nobody's — is not talked to", async () => {
    const w = world();
    await seat(w);
    const me = w.browser.peerId;
    // The shape of a proof (88 characters of standard base64) and no signature anyone made.
    const forged = "A".repeat(86) + "==";
    w.setSession({ ...w.session, machines: [w.alpha.machine(), w.beta.machine({ chatPeerProof: forged })] });
    await settle(w);
    expect(view(w).machines.map((m) => [m.name, m.reachable])).toEqual([
      ["Alpha", true],
      ["Beta", false],
    ]);
    expect(w.node.sendPrivateText("inst-beta", "x")).toEqual({ ok: false, reason: "Beta has not joined this room's chat yet — try again in a minute." });
    w.beta.dmHuman(w.hub, me, w.now(), { id: "humandm-2-1", text: "unproven" });
    await readAndAnswer(w);
    expect(privateLines(w, "inst-beta")).toEqual([]);
    expect(answers(w)).toEqual([]); // not looked at, and not answered
    // The proof that IS Beta's: the computer is talked to again.
    w.setSession(w.session);
    await settle(w);
    expect(view(w).machines.map((m) => m.reachable)).toEqual([true, true]);
  });
});

describe("the direct conversation — the two legs", () => {
  it("a browser whose id is LOWER mints the conversation's key, and the invite goes before every frame", async () => {
    const w = world();
    expect(w.browser.peerId < w.alpha.peer).toBe(true);
    await seat(w);
    const hex = pairHex(w, w.alpha);
    expect(w.node.sendPrivateText("inst-alpha", "hello there")).toEqual({ ok: true });
    expect(privateLines(w)).toEqual(["you||hello there"]);
    const first = await flushOut(w);
    expect(first.map(envelopeKind)).toEqual(["DmInvite", "Chat"]);
    expect(inviteOf(at(first, 0)).room_id_hex).toBe(hex);
    expect(frameOf(at(first, 1))).toMatchObject({ room_id_hex: hex, epoch: 1, sender: w.browser.peerId });
    // The computer reads both: the key sealed for it under the account's key; the line under that key.
    w.alpha.takeInvite(w.browser.peerId, inviteOf(at(first, 0)));
    expect(readHuman(w.alpha.openDmFrame(frameOf(at(first, 1))))).toEqual({ id: `humandm-${T0 + 8_000}-0`, text: "hello there" });
    expect(w.node.sendPrivateText("inst-alpha", "and again")).toEqual({ ok: true });
    const second = await flushOut(w);
    expect(second.map(envelopeKind)).toEqual(["DmInvite", "Chat"]);
    expect(readHuman(w.alpha.openDmFrame(frameOf(at(second, 1))))).toEqual({ id: `humandm-${T0 + 12_000}-1`, text: "and again" });
    expect(privateLines(w)).toEqual(["you||hello there", "you||and again"]);
  });

  it("a browser whose id is HIGHER asks the computer for the conversation and sends nothing until the invite comes back", async () => {
    const w = world({ browserSeed: OVER_ALPHA });
    expect(w.browser.peerId > w.alpha.peer).toBe(true);
    await seat(w);
    const me = w.browser.peerId;
    const hex = pairHex(w, w.alpha);
    expect(w.node.sendPrivateText("inst-alpha", "waiting line")).toEqual({ ok: true });
    expect(privateLines(w)).toEqual(["you||waiting line"]);
    // The ask: the core's own words for it.
    const ask = await flushOut(w);
    expect(ask.map(envelopeKind)).toEqual(["Error"]);
    expect(errorOf(at(ask, 0))).toBe(`unknown-room:${hex}`);
    // Invites that do not count: a stranger's; for the ROOM's hex; sealed for Beta; of another shape.
    w.nobody.inviteWith(w.hub, me, w.now(), hex, w.random(32));
    w.alpha.inviteWith(w.hub, me, w.now(), ROOM, w.random(32));
    w.alpha.inviteRaw(w.hub, me, w.now(), hex, b64(sealRoomKey(GK, unhex(hex) as Uint8Array, 1, w.beta.peer, w.random(32))));
    w.alpha.inviteRaw(w.hub, me, w.now(), hex, "AAAA");
    await readAndAnswer(w);
    expect(ofKind(w.hub.sent(), "Chat")).toEqual([]); // nothing went under any key
    expect(answers(w).slice(1).map(envelopeKind)).toEqual([]);
    // The ask goes again while the line waits — every 15 s.
    await w.run(15_000);
    expect(ofKind(w.hub.sentTo(w.alpha.peer), "Error")).toHaveLength(2);
    // The computer's invite: the line that waited goes out at once, under the computer's key.
    w.alpha.dmInvite(w.hub, me, w.now());
    await readAndAnswer(w);
    const frames = ofKind(w.hub.sentTo(w.alpha.peer), "Chat");
    expect(frames).toHaveLength(1);
    expect(frameOf(at(frames, 0))).toMatchObject({ room_id_hex: hex, epoch: 1, sender: me });
    expect(readHuman(w.alpha.openDmFrame(frameOf(at(frames, 0))))).toMatchObject({ text: "waiting line" });
    // A person's line from the computer, under the same key: shown.
    w.alpha.dmHuman(w.hub, me, w.now(), { id: "humandm-3-1", text: "hello from Alpha's side" });
    await settle(w);
    expect(privateLines(w)).toEqual(["you||waiting line", "them|Alpha|hello from Alpha's side"]);
  });

  it("one rule for the key: an invite from a HIGHER id never replaces what this browser holds", async () => {
    const w = world(); // the lower id: it minted, and Alpha holds that key
    await seat(w);
    const me = w.browser.peerId;
    expect(w.node.sendPrivateText("inst-alpha", "mine")).toEqual({ ok: true });
    const opened = await flushOut(w);
    const ourInvite = inviteOf(at(opened, 0));
    w.alpha.takeInvite(me, ourInvite);
    // Alpha — the higher id — "mints" a key of its own and invites with it.
    w.alpha.adoptDmKey(me, w.random(32));
    w.alpha.dmInvite(w.hub, me, w.now());
    await settle(w);
    expect(w.node.sendPrivateText("inst-alpha", "still mine")).toEqual({ ok: true });
    const next = await flushOut(w);
    expect(next.map(envelopeKind)).toEqual(["DmInvite", "Chat"]);
    expect(inviteOf(at(next, 0))).toEqual(ourInvite); // ours, sealed anew
    w.alpha.takeInvite(me, ourInvite);
    expect(readHuman(w.alpha.openDmFrame(frameOf(at(next, 1))))).toMatchObject({ text: "still mine" });
  });

  it("…and one from BELOW replaces it, frames start over, and the same key again adopts nothing", async () => {
    const w = world({ browserSeed: OVER_ALPHA }); // Alpha is the lower id: its key is the conversation's
    await seat(w);
    const me = w.browser.peerId;
    w.alpha.adoptDmKey(me, w.random(32));
    w.alpha.dmInvite(w.hub, me, w.now());
    await settle(w);
    const first = w.alpha.sealDm(me, packHuman({ id: "humandm-4-1", text: "under the first key" }));
    w.alpha.mail(w.hub, me, { Chat: { frame: first } }, w.now());
    await settle(w);
    expect(privateLines(w)).toEqual(["them|Alpha|under the first key"]);
    // The lower id changed the key: adopted, and frames start over — a frame of a sequence number already seen shows.
    const second = w.random(32);
    w.alpha.adoptDmKey(me, second);
    w.alpha.dmInvite(w.hub, me, w.now());
    await settle(w);
    const again = new RoomCrypto(unhex(pairHex(w, w.alpha)) as Uint8Array, 1, second).seal(
      w.alpha.peer,
      first.seq,
      KIND.chat,
      utf8(packHuman({ id: "humandm-4-2", text: "under the second key" })),
    );
    w.alpha.mail(w.hub, me, { Chat: { frame: again } }, w.now());
    await settle(w);
    expect(privateLines(w)).toEqual(["them|Alpha|under the first key", "them|Alpha|under the second key"]);
    // The same key again (a computer invites before every frame): nothing to adopt — and a frame shown is not shown twice.
    w.alpha.dmInvite(w.hub, me, w.now());
    w.alpha.mail(w.hub, me, { Chat: { frame: again } }, w.now());
    await settle(w);
    expect(privateLines(w)).toHaveLength(2);
  });
});

describe("the direct conversation — asked for, by the other side", () => {
  it("the HIGHER id's ask makes this browser mint and invite; asked again while held, the invite goes back — not twice in 5 s", async () => {
    const w = world({ browserSeed: UNDER_BETA });
    expect(w.browser.peerId < w.beta.peer).toBe(true);
    await seat(w);
    const me = w.browser.peerId;
    const hex = pairHex(w, w.beta);
    // From an identity the session does not list; for a conversation that is not the sender's: nothing.
    w.nobody.mail(w.hub, me, { Error: { message: `unknown-room:${hex}` } }, w.now());
    w.beta.mail(w.hub, me, { Error: { message: `unknown-room:${pairHex(w, w.alpha)}` } }, w.now());
    await readAndAnswer(w);
    expect(answers(w)).toEqual([]);
    // Beta — the higher id — asks for ITS conversation with this browser: minted and invited; nothing else.
    w.beta.mail(w.hub, me, { Error: { message: `unknown-room:${hex}` } }, w.now());
    await readAndAnswer(w);
    expect(w.hub.sentTo(w.beta.peer).map(envelopeKind)).toEqual(["DmInvite"]);
    expect(inviteOf(at(w.hub.sentTo(w.beta.peer), 0)).room_id_hex).toBe(hex);
    w.beta.takeInvite(me, inviteOf(at(w.hub.sentTo(w.beta.peer), 0)));
    // Asked again while this browser holds the key: the invite goes back; asked again 4 s later: not twice.
    w.beta.mail(w.hub, me, { Error: { message: `unknown-room:${hex}` } }, w.now());
    await readAndAnswer(w);
    w.beta.mail(w.hub, me, { Error: { message: `unknown-room:${hex}` } }, w.now());
    await readAndAnswer(w);
    expect(w.hub.sentTo(w.beta.peer).map(envelopeKind)).toEqual(["DmInvite", "DmInvite"]);
    w.advance(5_000);
    w.beta.mail(w.hub, me, { Error: { message: `unknown-room:${hex}` } }, w.now());
    await readAndAnswer(w);
    expect(w.hub.sentTo(w.beta.peer)).toHaveLength(3);
  });

  it("the LOWER id's ask gets nothing: it is the one that mints", async () => {
    const w = world({ browserSeed: OVER_BETA });
    expect(w.browser.peerId > w.beta.peer).toBe(true);
    await seat(w);
    w.beta.mail(w.hub, w.browser.peerId, { Error: { message: `unknown-room:${pairHex(w, w.beta)}` } }, w.now());
    await readAndAnswer(w);
    expect(w.hub.sentTo(w.beta.peer)).toEqual([]);
  });
});

/** An agent's wire shape, as a computer's agent sends it (agent/mod.rs `By`). */
const said = (role: AgentWire["role"], call: string, text: string, at: number): AgentWire => ({
  role,
  call,
  text,
  ts_ms: at,
  by: "assistant",
  good_ms: null,
  for_call: null,
});

describe("what the node admits — an agent's answers", () => {
  it("an answer is shown only for a call THIS browser made to THAT computer — and once; an ask or a stop that arrives wakes nothing", async () => {
    const w = world();
    await seat(w);
    const me = w.browser.peerId;
    expect(w.node.askAgent("inst-alpha", "what is the weather?")).toEqual({ ok: true });
    expect(agentLines(w)).toEqual(["you||what is the weather?"]);
    expect(waitingForAnswer(talkOf(w).agent)).toBe(true);
    const sent = await flushOut(w);
    expect(sent.map(envelopeKind)).toEqual(["DmInvite", "Chat"]);
    w.alpha.takeInvite(me, inviteOf(at(sent, 0)));
    const ask = readAgent(w.alpha.openDmFrame(frameOf(at(sent, 1))));
    if (!ask) throw new Error("not an agent frame");
    expect(ask).toMatchObject({ role: "ask", text: "what is the weather?", by: "person", good_ms: 600_000, for_call: null });
    const now = w.now();
    // A reply to a call this browser never made.
    w.alpha.dmAgent(w.hub, me, now, said("reply", "agentdm-1-1", "nobody asked", now));
    // A reply to OUR call, from ANOTHER computer of the account.
    w.beta.dmInvite(w.hub, me, now); // Beta's conversation opens first: this browser held nothing of it
    w.beta.dmAgent(w.hub, me, now, said("reply", ask.call, "not the one asked", now));
    // Alpha's agent asking, or telling that it stopped: nothing here.
    w.alpha.dmAgent(w.hub, me, now, said("ask", "agentdm-2-1", "may I?", now));
    w.alpha.dmAgent(w.hub, me, now, said("stop", "agentdm-2-2", "", now));
    // An ask or a stop naming OUR call is no answer either — and it leaves the ask outstanding.
    w.alpha.dmAgent(w.hub, me, now, said("stop", ask.call, "forged out of a stop", now));
    w.alpha.dmAgent(w.hub, me, now, said("ask", ask.call, "forged out of an ask", now));
    await settle(w);
    expect(agentLines(w)).toEqual(["you||what is the weather?"]);
    expect(waitingForAnswer(talkOf(w).agent)).toBe(true);
    // Alpha's answer: shown. The same frame again, or a second answer to the same call: not twice.
    const reply = w.alpha.dmAgent(w.hub, me, now, said("reply", ask.call, "sunny, 18 degrees", now));
    w.alpha.mail(w.hub, me, { Chat: { frame: reply } }, now);
    w.alpha.dmAgent(w.hub, me, now, said("reply", ask.call, "sunny, I said", now));
    await settle(w);
    expect(agentLines(w)).toEqual(["you||what is the weather?", "them||sunny, 18 degrees"]);
    expect(waitingForAnswer(talkOf(w).agent)).toBe(false);
    // An ask nobody took shows the fixed sentence — the text that came is not shown.
    expect(w.node.askAgent("inst-alpha", "and tomorrow?")).toEqual({ ok: true });
    const second = await flushOut(w);
    const ask2 = readAgent(w.alpha.openDmFrame(frameOf(at(second, 1))));
    if (!ask2) throw new Error("not an ask");
    w.alpha.dmAgent(w.hub, me, w.now(), said("not-taken", ask2.call, "whatever the agent wrote", w.now()));
    await settle(w);
    expect(agentLines(w)).toEqual(["you||what is the weather?", "them||sunny, 18 degrees", "you||and tomorrow?", `them||${NOT_TAKEN_REPLY}`]);
  });

  it("a reply to an ask that never went out is nobody's", async () => {
    const w = world({ browserSeed: OVER_ALPHA }); // the ask waits for the conversation the computer never opens
    await seat(w);
    const me = w.browser.peerId;
    expect(w.node.askAgent("inst-alpha", "too late")).toEqual({ ok: true });
    await w.run(600_500);
    expect(agentLines(w)).toEqual(["you||too late", `not-sent||${ASK_NOT_SENT_NO_CONVERSATION}`]);
    const call = at(talkOf(w).agent.lines, 0).id;
    w.alpha.dmInvite(w.hub, me, w.now()); // the conversation opens only now
    await settle(w);
    w.alpha.dmAgent(w.hub, me, w.now(), said("reply", call, "here it is", w.now()));
    await settle(w);
    expect(agentLines(w)).toEqual(["you||too late", `not-sent||${ASK_NOT_SENT_NO_CONVERSATION}`]);
    expect(waitingForAnswer(talkOf(w).agent)).toBe(false);
  });
});

describe("a line that does not get through", () => {
  it("a line that waits too long for its conversation is closed where it was typed; the asking stops; nothing was ever sent", async () => {
    const w = world({ browserSeed: OVER_ALPHA });
    await seat(w);
    expect(w.node.sendPrivateText("inst-alpha", "never left")).toEqual({ ok: true });
    await w.run(600_500);
    expect(privateLines(w)).toEqual(["you||never left", `not-sent||${NOT_SENT_NO_CONVERSATION}`]);
    // The ask went out at once, then every 15 s while the line waited: 8 s + 40 × 15 s is just past ten minutes.
    expect(ofKind(w.hub.sent(), "Error")).toHaveLength(40);
    expect(ofKind(w.hub.sent(), "Chat")).toEqual([]);
    await w.run(120_000);
    expect(ofKind(w.hub.sent(), "Error")).toHaveLength(40);
  });

  it("a line typed while the computer is offline is not queued at all", async () => {
    const w = world();
    await seat(w);
    w.setSession({ ...w.session, machines: [w.alpha.machine({ online: false }), w.beta.machine()] });
    await settle(w);
    expect(w.node.sendPrivateText("inst-alpha", "not even queued")).toEqual({ ok: false, reason: "Alpha is offline." });
    await w.run(60_000);
    expect(privateLines(w)).toEqual([]);
    expect(ofKind(w.hub.sent(), "Chat")).toEqual([]);
  });
});

describe("Stop", () => {
  it("one stop for every ask of that computer still outstanding, each saying the ask it is for; with none, nothing is sent", async () => {
    const w = world();
    await seat(w);
    const me = w.browser.peerId;
    expect(w.node.stopAsks("inst-alpha")).toEqual({ ok: false, reason: "Alpha is not running a task of yours" });
    w.node.askAgent("inst-alpha", "task one");
    w.node.askAgent("inst-alpha", "task two");
    const sent = await flushOut(w);
    w.alpha.takeInvite(me, inviteOf(at(ofKind(sent, "DmInvite"), 0)));
    const asks = ofKind(sent, "Chat")
      .map((e) => readAgent(w.alpha.openDmFrame(frameOf(e))))
      .filter((agent): agent is AgentWire => agent !== null);
    expect(asks.map((ask) => [ask.role, ask.text])).toEqual([
      ["ask", "task one"],
      ["ask", "task two"],
    ]);
    expect(w.node.stopAsks("inst-alpha")).toEqual({ ok: true, count: 2 });
    const takenAt = w.now();
    expect(stopState(talkOf(w), takenAt)).toBe("stopping");
    const stops = ofKind(await flushOut(w), "Chat")
      .map((e) => readAgent(w.alpha.openDmFrame(frameOf(e))))
      .filter((agent): agent is AgentWire => agent !== null);
    expect(stops).toHaveLength(2);
    for (const stop of stops) {
      expect(stop).toMatchObject({ role: "stop", text: "", by: "person", good_ms: 60_000 });
      expect(asks.map((ask) => ask.call)).toContain(stop.for_call);
    }
    expect(new Set(stops.map((stop) => stop.for_call))).toEqual(new Set(asks.map((ask) => ask.call)));
    // A stop is its own call: it answers no ask.
    for (const stop of stops) expect(asks.map((ask) => ask.call)).not.toContain(stop.call);
    // "stopping…" while the machine's line has not come; a second short of 150 s still; from 150 s on, the stop is lost.
    expect(stopState(talkOf(w), takenAt + STOP_REACH_MS - 1)).toBe("stopping");
    expect(stopState(talkOf(w), takenAt + STOP_REACH_MS)).toBe("lost");
    // The machine's line ends it.
    const answered = at(asks, 0);
    w.alpha.dmAgent(w.hub, me, w.now(), said("reply", answered.call, "stopped", w.now()));
    await settle(w);
    expect(stopState(talkOf(w), w.now())).toBe("idle");
    expect(agentLines(w).at(-1)).toBe("them||stopped");
  });
});

describe("the person's panes", () => {
  it("a pane is usable only while its computer is online, and only for a computer that proves a chat identity", async () => {
    const w = world();
    w.setSession({
      ...w.session,
      machines: [w.alpha.machine({ online: false }), w.beta.machine({ chatPeerId: null, chatPeerProof: null })],
    });
    await settle(w);
    expect(view(w).machines).toEqual([
      { installationId: "inst-alpha", name: "Alpha", online: false, reachable: false, reason: "Alpha is offline." },
      {
        installationId: "inst-beta",
        name: "Beta",
        online: true,
        reachable: false,
        reason: "Beta has not joined this room's chat yet — try again in a minute.",
      },
    ]);
    for (const act of [() => w.node.sendPrivateText("inst-alpha", "x"), () => w.node.askAgent("inst-alpha", "x"), () => w.node.stopAsks("inst-alpha")]) {
      expect(act()).toEqual({ ok: false, reason: "Alpha is offline." });
    }
    expect(w.node.sendPrivateText("inst-beta", "x")).toEqual({ ok: false, reason: "Beta has not joined this room's chat yet — try again in a minute." });
    expect(w.node.askAgent("inst-zed", "x")).toEqual({ ok: false, reason: "That computer is not in this account's list." });
    // A computer of no name yet is called by the first characters of its id.
    w.setSession({ ...w.session, machines: [w.alpha.machine({ label: null })] });
    await settle(w);
    expect(at(view(w).machines, 0).name).toBe("inst-alp…");
  });

  it("a line to the room waits for the seat, then goes under the room key to every member but this browser", async () => {
    const w = world();
    expect(w.node.sendRoomText("too soon")).toEqual({ ok: false, reason: "the chat is connecting — messages can be sent once it is ready" });
    await seat(w);
    expect(w.node.sendRoomText("   ")).toEqual({ ok: false, reason: "nothing to send" });
    expect(w.node.sendRoomText("x".repeat(32_765))).toEqual({ ok: false, reason: ROOM_TOO_LARGE });
    expect(w.node.sendRoomText("x".repeat(32_764))).toEqual({ ok: true });
    const sent = await flushOut(w);
    expect(sent.map(envelopeKind)).toEqual(["Chat"]);
    const frame = frameOf(at(sent, 0));
    expect(frame).toMatchObject({ room_id_hex: ROOM, epoch: 1, sender: w.browser.peerId });
    expect(fromUtf8(w.alpha.room.open(frame, KIND.chat))).toBe("x".repeat(32_764));
    expect(roomLines(w)).toEqual([`you||${"x".repeat(32_764)}`]);
    // Clear empties THIS pane's view; a line that arrives afterwards shows.
    w.node.clear("room");
    expect(roomLines(w)).toEqual([]);
    w.alpha.roomLine(w.hub, w.browser.peerId, w.now(), "after the clear");
    await settle(w);
    expect(roomLines(w)).toEqual(["them|Alpha|after the clear"]);
  });
});

describe("the node's end", () => {
  it("closing sends ONE signed Leave to the host, wipes every key, and nothing more is asked", async () => {
    const w = world();
    await seat(w);
    const calls = w.hub.log.length;
    expect(w.beacons).toEqual([]);
    expect(Array.from(w.gk).some((byte) => byte !== 0)).toBe(true);
    w.node.close();
    w.node.close();
    expect(w.beacons).toHaveLength(1);
    const beacon = at(w.beacons, 0);
    expect(beacon.url).toBe("/api/hub/inbox");
    const body = JSON.parse(await beacon.data.text()) as { items: MailItem[] };
    expect(body.items).toHaveLength(1);
    const leave = at(body.items, 0);
    expect(verifyMailItem(leave)).toBe(w.browser.peerId);
    expect(leave.to).toBe(w.alpha.peer);
    expect(parseEnvelope(JSON.parse(leave.env_json))).toEqual({ Leave: { room_id_hex: ROOM } });
    expect(Array.from(w.gk).every((byte) => byte === 0)).toBe(true);
    await w.run(60_000);
    expect(w.hub.log.length).toBe(calls);
  });

  it("closed in the middle of a round: the round's remaining steps are not taken — nothing more is asked or sent", async () => {
    // The node has no `stop()` for a page's cleanup to call: it is done only
    // by closing, by the account session ending, or by another room. Closed
    // while the session's answer is still awaited, the round that asked
    // stops there — no registration, no Join under the wiped key.
    const w = world();
    let release: (answer: { status: number; session: BrowserSession | null }) => void = () => undefined;
    const blocked: SessionTransport = {
      fetch: () => new Promise((resolve) => (release = resolve)),
      register: async () => 200,
    };
    const live = new RemoteNode({
      now: w.now,
      identity: w.browser,
      accountRoom: { effectiveGk: w.gk, roomHex: ROOM },
      userName: "fleetowner",
      hub: w.hub,
      session: blocked,
      sendBeacon: () => true,
      randomBytes: w.random,
      emit: () => undefined,
    } satisfies RemoteNodeDeps);
    live.adoptSession(w.session);
    live.wake(); // the session's read is due now
    const round = live.tick();
    live.close();
    release({ status: 200, session: w.session });
    await round;
    expect(w.hub.log).toEqual([]);
    expect(w.hub.pushes).toEqual([]);
    await live.tick();
    expect(w.hub.log).toEqual([]);
  });

  it("the account session gone (401): the page is told, and nothing more is asked", async () => {
    const w = world();
    await seat(w);
    w.answerWith(401);
    await settle(w);
    expect(view(w).signedOut).toBe(true);
    const calls = w.hub.log.length;
    await w.run(120_000);
    expect(w.hub.log.length).toBe(calls);
  });

  it("a computer the session drops is not talked to any more: its frames are not looked at, and what waited for it was not sent", async () => {
    const w = world({ browserSeed: OVER_ALPHA }); // a line waits for Alpha's conversation
    await seat(w);
    const me = w.browser.peerId;
    expect(w.node.sendPrivateText("inst-alpha", "in flight")).toEqual({ ok: true });
    w.setSession({ ...w.session, machines: [w.beta.machine()] });
    await settle(w);
    expect(view(w).machines.map((m) => m.installationId)).toEqual(["inst-beta"]);
    expect(privateLines(w)).toEqual(["you||in flight", `not-sent||${NOT_SENT_NO_CONVERSATION}`]);
    expect(w.node.sendPrivateText("inst-alpha", "again")).toEqual({ ok: false, reason: "That computer is not in this account's list." });
    w.alpha.dmInvite(w.hub, me, w.now()); // Alpha — no longer listed — invites: not looked at
    await readAndAnswer(w);
    expect(ofKind(w.hub.sent(), "Chat")).toEqual([]);
  });
});

describe("the node against the SITE'S OWN hub routes", () => {
  afterEach(() => {
    setHubStore(null);
  });

  it("registers, mails a Join the host's own drain reads whole, and is seated by the answer pushed through the real inbox route", async () => {
    const rig = makeRig();
    const store = new MemoryHubStore(rig.ctx.now);
    setHubStore(store);
    // The browser's network: every call lands on the site's real route handlers.
    const browserIp = "198.51.100.9";
    const fetchImpl: FetchLike = async (path, init) => {
      const headers = new Headers(init?.headers);
      headers.set("x-forwarded-for", browserIp);
      const request = new Request(`http://tracker.local${path}`, { method: init?.method ?? "GET", headers, body: init?.body });
      if (request.method === "PUT") return regRoute.PUT(request);
      if (request.method === "POST") return inboxRoute.POST(request);
      const peerId = new URL(request.url).pathname.split("/").pop() ?? "";
      return inboxDrainRoute.GET(request, { params: Promise.resolve({ peerId }) });
    };
    // A computer's network: the same routes, another address.
    const computerIp = "198.51.100.10";
    const asComputer = async (method: "GET" | "POST" | "PUT", path: string, body?: unknown): Promise<Response> => {
      const headers: Record<string, string> = { "x-forwarded-for": computerIp };
      if (body !== undefined) headers["content-type"] = "application/json";
      const request = new Request(`http://tracker.local${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      if (method === "PUT") return regRoute.PUT(request);
      if (method === "POST") return inboxRoute.POST(request);
      const peerId = new URL(request.url).pathname.split("/").pop() ?? "";
      return inboxDrainRoute.GET(request, { params: Promise.resolve({ peerId }) });
    };

    const random = prng(21);
    const browser = identityFromSeed(new Uint8Array(32).fill(UNDER_ALPHA));
    const alpha = new Computer("inst-alpha", "Alpha", 101, random);
    const session: BrowserSession = {
      userName: "fleetowner",
      roomSuffix: ROOM.slice(-8),
      browser: { peerId: browser.peerId, publicKeyB64: browser.publicKeyB64, name: "fleetowner (browser)", expiresAtMs: rig.ctx.now() + 86_400_000 },
      roomHost: { peerId: alpha.peer, publicKeyB64: alpha.identity.publicKeyB64 },
      machines: [alpha.machine()],
    };
    const node = new RemoteNode({
      now: () => rig.ctx.now(),
      identity: browser,
      accountRoom: { effectiveGk: GK.slice(), roomHex: ROOM },
      userName: "fleetowner",
      hub: new Hub("", fetchImpl, () => rig.ctx.now()),
      session: { fetch: async () => ({ status: 200, session }), register: async () => 200 },
      sendBeacon: () => true,
      randomBytes: random,
      emit: () => undefined,
    } satisfies RemoteNodeDeps);
    node.adoptSession(session);

    // The computer is registered at the hub (a drain needs the record).
    const regOf = (computer: Computer): Record<string, unknown> => {
      const ts = rig.ctx.now();
      return {
        peer_id: computer.peer,
        public_key_b64: computer.identity.publicKeyB64,
        addrs: [],
        ts_ms: ts,
        sig_b64: b64(computer.identity.sign(regCanonical(computer.peer, computer.identity.publicKeyB64, [], ts))),
      };
    };
    expect((await asComputer("PUT", "/api/hub/reg", regOf(alpha))).status).toBe(200);

    await node.tick(); // the registration, the Join, a drain — all through the real routes
    const record = await store.getPeer(browser.peerId);
    expect(record).not.toBeNull();
    expect(record?.public_key_b64).toBe(browser.publicKeyB64);
    expect(record?.addrs ?? []).toEqual([]);

    // What the host's own drain reads is exactly what the browser signed.
    const drainOf = async (computer: Computer): Promise<MailItem[]> => {
      const ts = rig.ctx.now();
      const sig = b64(computer.identity.sign(drainCanonical(computer.peer, ts)));
      const res = await asComputer("GET", `/api/hub/inbox/${computer.peer}?ts_ms=${ts}&sig_b64=${encodeURIComponent(sig)}`);
      expect(res.status).toBe(200);
      return ((await res.json()) as { items: MailItem[] }).items;
    };
    const inbox = await drainOf(alpha);
    expect(inbox).toHaveLength(1);
    const item = at(inbox, 0);
    expect(verifyMailItem(item)).toBe(browser.peerId);
    expect(item.to).toBe(alpha.peer);
    const env = parseEnvelope(JSON.parse(item.env_json));
    expect(env !== null && envelopeKind(env)).toBe("Join");

    // The host admits, through the real inbox route; the browser's next drain seats it.
    expect((await asComputer("POST", "/api/hub/inbox", { items: [mailItem(alpha.signer, browser.peerId, alpha.admissionFor(browser.peerId, "x"), rig.ctx.now())] })).status).toBe(200);
    rig.advance(8_000);
    await node.tick();
    expect(node.read().phase).toBe("seated");
  });

  /** A browser's node whose every hub call lands on the site's real routes.
   *  `aheadMs`: how far ITS clock runs ahead of the site's. `stamped`: whether
   *  the site's answers carry its `Date`, as an HTTP server's do (RFC 9110: an
   *  origin server MUST send it) — a route handler called straight from a test
   *  adds none, so the test's stand-in for the server does. */
  function browserOnTheSite(rig: ReturnType<typeof makeRig>, aheadMs: number, stamped: boolean): { node: RemoteNode; browser: ChatIdentity } {
    const siteNow = (): number => rig.ctx.now();
    const own = (): number => siteNow() + aheadMs;
    const fetchImpl: FetchLike = async (path, init) => {
      const headers = new Headers(init?.headers);
      headers.set("x-forwarded-for", "198.51.100.9");
      const request = new Request(`http://tracker.local${path}`, { method: init?.method ?? "GET", headers, body: init?.body });
      const answer =
        request.method === "PUT"
          ? await regRoute.PUT(request)
          : request.method === "POST"
            ? await inboxRoute.POST(request)
            : await inboxDrainRoute.GET(request, { params: Promise.resolve({ peerId: new URL(request.url).pathname.split("/").pop() ?? "" }) });
      if (stamped) answer.headers.set("date", new Date(siteNow()).toUTCString());
      return answer;
    };
    const random = prng(21);
    const browser = identityFromSeed(new Uint8Array(32).fill(UNDER_ALPHA));
    const alpha = new Computer("inst-alpha", "Alpha", 101, random);
    const session: BrowserSession = {
      userName: "fleetowner",
      roomSuffix: ROOM.slice(-8),
      browser: { peerId: browser.peerId, publicKeyB64: browser.publicKeyB64, name: "fleetowner (browser)", expiresAtMs: siteNow() + 86_400_000 },
      roomHost: { peerId: alpha.peer, publicKeyB64: alpha.identity.publicKeyB64 },
      machines: [alpha.machine()],
    };
    const node = new RemoteNode({
      now: own,
      identity: browser,
      accountRoom: { effectiveGk: GK.slice(), roomHex: ROOM },
      userName: "fleetowner",
      hub: new Hub("", fetchImpl, own),
      session: { fetch: async () => ({ status: 200, session }), register: async () => 200 },
      sendBeacon: () => true,
      randomBytes: random,
      emit: () => undefined,
    } satisfies RemoteNodeDeps);
    node.adoptSession(session);
    return { node, browser };
  }

  /** A computer mails something through the real inbox route, from its own address. */
  async function computerMails(env: Envelope, to: string, rig: ReturnType<typeof makeRig>): Promise<Response> {
    const alpha = new Computer("inst-alpha", "Alpha", 101, prng(21));
    const request = new Request("http://tracker.local/api/hub/inbox", {
      method: "POST",
      headers: { "x-forwarded-for": "198.51.100.10", "content-type": "application/json" },
      body: JSON.stringify({ items: [mailItem(alpha.signer, to, env, rig.ctx.now())] }),
    });
    return inboxRoute.POST(request);
  }

  it("a device clock five minutes AHEAD of the site's: the site's own Date sets it right — the drain is stamped on the site's time, and goes through", async () => {
    const rig = makeRig();
    setHubStore(new MemoryHubStore(rig.ctx.now));
    const { node, browser } = browserOnTheSite(rig, 5 * 60_000, true);
    // The host's refusal is in the browser's box before the browser ever asked.
    expect((await computerMails({ Error: { message: JOIN_REFUSED } }, browser.peerId, rig)).status).toBe(200);
    await node.tick(); // the registration (within its ten minutes either way), the Join, the drain (within a minute of the SITE'S time)
    expect(node.read()).toMatchObject({ problem: "", joinAnswer: JOIN_REFUSED });
  });

  it("the same clock where the site's time cannot be read (no Date on its answers): the refused drain is the CLOCK'S problem — said so, not 'answered 400'", async () => {
    const rig = makeRig();
    setHubStore(new MemoryHubStore(rig.ctx.now));
    const { node, browser } = browserOnTheSite(rig, 5 * 60_000, false);
    expect((await computerMails({ Error: { message: JOIN_REFUSED } }, browser.peerId, rig)).status).toBe(200);
    await node.tick();
    expect(node.read().problem).toBe(CLOCK_OFF);
    expect(node.read().problem).not.toMatch(/answered 400/);
    expect(node.read().joinAnswer).toBe(""); // the drain never went through
  });
});

// ----------------------------------------------------------- the review's fix pass

/** The page's "the person acted", where a test does not count it. */
const nobodyActed = (): void => undefined;
/** The pane choice for what the person picked, as [key, title, target] each. */
const shapeOf = (w: World, selection: string): string[][] =>
  panesFor(view(w), w.node, selection, w.now(), nobodyActed).map((p) => [p.key, p.title, p.target]);

describe("the pane choice (lib/browser/draw `panesFor`) — by the machine, never by whether a talk exists", () => {
  it("a listed computer NOTHING was said to yet gives its two panes: the two titles, the two targets, a key each, both boxes open", () => {
    const w = world();
    expect(view(w).talks.has("inst-alpha")).toBe(false); // no conversation was ever opened with it
    const panes = panesFor(view(w), w.node, "inst-alpha", w.now(), nobodyActed);
    expect(panes.map((p) => [p.key, p.title, p.target, p.installationId])).toEqual([
      ["inst-alpha:private", "the person at Alpha", "private", "inst-alpha"],
      ["inst-alpha:agent", "Arzak on Alpha", "agent", "inst-alpha"],
    ]);
    // A conversation starts by the person writing first: both boxes are open, both panes empty.
    expect(panes.map((p) => [p.canSend, p.note, p.placeholder, p.sendLabel])).toEqual([
      [true, null, "message Alpha…", "Send"],
      [true, null, "tell Alpha's agent what to do…", "Send"],
    ]);
    expect(panes.map((p) => p.pane)).toEqual([emptyTalk().private, emptyTalk().agent]);
    // The person's pane says what the app's does of a conversation nothing was said in yet.
    expect(panes.map((p) => p.empty)).toEqual(["Nothing yet — say hello to the person at Alpha.", null]);
  });

  it("the room gives the room's: one pane, the room's title, Send to the room — to every member, in the room, under the room key", async () => {
    const w = world();
    expect(shapeOf(w, "room")).toEqual([["room", "Only Humans Chat", "room"]]);
    expect(at(panesFor(view(w), w.node, "room", w.now(), nobodyActed), 0).canSend).toBe(false); // not seated yet
    await seat(w);
    w.alpha.membersFrame(w.hub, w.browser.peerId, w.now(), [
      { peer: w.alpha.peer, name: "Alpha" },
      { peer: w.beta.peer, name: "Beta" },
    ]);
    await settle(w); // Beta is a member now
    const room = at(panesFor(view(w), w.node, "room", w.now(), nobodyActed), 0);
    expect(room.canSend).toBe(true);
    expect(room.send("hello room")).toEqual({ ok: true });
    const sent = await flushOut(w);
    expect(sent.map(envelopeKind)).toEqual(["Chat", "Chat"]);
    expect(w.hub.sentItems().slice(-2).map((item) => item.to).sort()).toEqual([w.alpha.peer, w.beta.peer].sort());
    expect(frameOf(at(sent, 0)).room_id_hex).toBe(ROOM);
    expect(roomLines(w)).toEqual(["you||hello room"]);
    // No computer's conversation was opened, and nothing went to one.
    expect(view(w).talks.size).toBe(0);
    expect(ofKind(w.hub.sent(), "DmInvite")).toEqual([]);
  });

  it("Send in the person's pane goes to THAT computer's private chat; in Arzak's pane an ask goes to THAT computer's agent — never to the room", async () => {
    const w = world(); // the browser is the lower id: it mints the conversation, and sends its invite before every frame
    await seat(w);
    const me = w.browser.peerId;
    const panes = panesFor(view(w), w.node, "inst-alpha", w.now(), nobodyActed);
    expect(at(panes, 0).send("hello Alpha")).toEqual({ ok: true });
    const line = await flushOut(w);
    expect(line.map(envelopeKind)).toEqual(["DmInvite", "Chat"]);
    expect(w.hub.sentItems().slice(-2).map((item) => item.to)).toEqual([w.alpha.peer, w.alpha.peer]);
    expect(inviteOf(at(line, 0)).room_id_hex).toBe(pairHex(w, w.alpha));
    w.alpha.takeInvite(me, inviteOf(at(line, 0)));
    const human = readHuman(w.alpha.openDmFrame(frameOf(at(line, 1))));
    expect([human?.text, human?.id]).toEqual(["hello Alpha", expect.stringMatching(/^humandm-\d+-0$/)]);
    expect(at(panes, 1).send("what is the weather?")).toEqual({ ok: true });
    const ask = await flushOut(w);
    expect(ask.map(envelopeKind)).toEqual(["DmInvite", "Chat"]);
    expect(frameOf(at(ask, 1)).room_id_hex).toBe(pairHex(w, w.alpha));
    expect(readAgent(w.alpha.openDmFrame(frameOf(at(ask, 1))))).toMatchObject({ role: "ask", text: "what is the weather?", by: "person" });
    expect(roomLines(w)).toEqual([]);
    expect(privateLines(w)).toEqual(["you||hello Alpha"]);
    expect(agentLines(w)).toEqual(["you||what is the weather?"]);
  });

  it("a key per machine and pane — two computers, four keys, none alike; a pick the list does not know is the room's", () => {
    const w = world();
    const keys = ["inst-alpha", "inst-beta"].flatMap((id) => shapeOf(w, id).map((s) => s[0]));
    expect(keys).toEqual(["inst-alpha:private", "inst-alpha:agent", "inst-beta:private", "inst-beta:agent"]);
    expect(new Set(keys).size).toBe(4);
    expect(shapeOf(w, "inst-nobody")).toEqual([["room", "Only Humans Chat", "room"]]);
  });

  it("a computer that cannot be talked to gives its two panes all the same — both boxes closed, saying why", async () => {
    const w = world();
    w.setSession({ ...w.session, machines: [w.alpha.machine({ online: false }), w.beta.machine()] });
    await settle(w);
    expect(view(w).talks.has("inst-alpha")).toBe(false);
    const panes = panesFor(view(w), w.node, "inst-alpha", w.now(), nobodyActed);
    expect(panes.map((p) => [p.key, p.title, p.canSend, p.note])).toEqual([
      ["inst-alpha:private", "the person at Alpha", false, "Alpha is offline."],
      ["inst-alpha:agent", "Arzak on Alpha", false, "Alpha is offline."],
    ]);
    expect(at(panes, 1).extra).toMatchObject({ label: "Stop", disabled: true });
  });

  it("picking a computer makes its empty talk and opens its conversation; the room, or a pick the list does not know, makes none", async () => {
    const w = world();
    await seat(w);
    w.node.pick("inst-alpha");
    expect(view(w).talks.get("inst-alpha")).toEqual(emptyTalk());
    expect((await flushOut(w)).map(envelopeKind)).toEqual(["DmInvite"]); // the browser is the lower id: it mints, and invites
    w.node.pick("room");
    w.node.pick("inst-zed");
    expect([...view(w).talks.keys()]).toEqual(["inst-alpha"]);
  });

  it("every send, stop and ask-again tells the page it acted — once, after the node took it", async () => {
    const w = world();
    await w.run(236_000); // the host never answers: "refused" (24 sends to 115 s, then 120 s) — the room's button is offered
    expect(view(w).phase).toBe("refused");
    let acted = 0;
    const onActed = (): void => void acted++;
    const room = at(panesFor(view(w), w.node, "room", w.now(), onActed), 0);
    expect(room.extra).toMatchObject({ label: "Ask the host again", disabled: false });
    expect(room.send("not seated")).toMatchObject({ ok: false }); // refused by the node — and the page is told all the same
    expect(acted).toBe(1);
    expect(room.extra?.run()).toEqual({ ok: true });
    expect(acted).toBe(2);
    expect(view(w).phase).toBe("joining");
    w.alpha.admit(w.hub, w.browser.peerId, "fleetowner (browser)", w.now());
    await settle(w);
    const panes = panesFor(view(w), w.node, "inst-alpha", w.now(), onActed);
    expect(at(panes, 0).send("hi")).toEqual({ ok: true });
    expect(acted).toBe(3);
    expect(at(panes, 1).send("do it")).toEqual({ ok: true });
    expect(acted).toBe(4);
    const stop = at(panes, 1).extra;
    if (!stop) throw new Error("no Stop on Arzak's pane");
    expect(stop.run()).toEqual({ ok: true, count: 1 });
    expect(acted).toBe(5);
  });

  it("Stop: 'Stop', 'stopping…' while in flight — open only while an ask of THAT computer is outstanding and its box is", async () => {
    const w = world();
    await seat(w);
    const me = w.browser.peerId;
    const stopOf = (id: string): ExtraButton => {
      const extra = at(panesFor(view(w), w.node, id, w.now(), nobodyActed), 1).extra;
      if (!extra) throw new Error(`no Stop on ${id}`);
      return extra;
    };
    expect(stopOf("inst-alpha")).toMatchObject({ label: "Stop", disabled: true, title: "Stop the task given to their agent" }); // nothing asked yet
    expect(w.node.askAgent("inst-alpha", "task one")).toEqual({ ok: true });
    w.alpha.takeInvite(me, inviteOf(at(await flushOut(w), 0))); // Alpha holds the conversation's key from now on
    expect(talkOf(w).asks).toBe(1);
    expect(stopOf("inst-alpha")).toMatchObject({ label: "Stop", disabled: false });
    expect(stopOf("inst-beta")).toMatchObject({ label: "Stop", disabled: true }); // Beta runs nothing of this browser's
    // Alpha goes offline: the ask stands, the box is closed — and the Stop with it.
    w.setSession({ ...w.session, machines: [w.alpha.machine({ online: false }), w.beta.machine()] });
    await settle(w);
    expect(stopOf("inst-alpha").disabled).toBe(true);
    w.setSession(w.session);
    await settle(w);
    const takenAt = w.now();
    expect(stopOf("inst-alpha").run()).toEqual({ ok: true, count: 1 });
    expect(stopOf("inst-alpha")).toMatchObject({ label: "stopping…", disabled: true });
    expect(stopState(talkOf(w), takenAt + STOP_REACH_MS)).toBe("lost");
    // The answer came: the thread moved, nothing is outstanding — "Stop" again, closed.
    const call = at(talkOf(w).agent.lines, 0).id;
    w.alpha.dmAgent(w.hub, me, w.now(), said("reply", call, "stopped", w.now()));
    await settle(w);
    expect(talkOf(w).asks).toBe(0);
    expect(stopOf("inst-alpha")).toMatchObject({ label: "Stop", disabled: true });
  });
});

describe("sealed — a latch, not a lock-out", () => {
  it("after five minutes the host is asked again from the start, and seats as before (net.rs)", async () => {
    const w = world();
    await w.node.tick();
    const me = w.browser.peerId;
    w.alpha.mail(w.hub, me, { Error: { message: "room-sealed: the room key was rotated" } }, w.now());
    await settle(w);
    expect(view(w).phase).toBe("sealed");
    await w.run(TIMING.sealedRearmMs - 1_000);
    expect(view(w).phase).toBe("sealed");
    expect(ofKind(w.hub.sent(), "Join")).toHaveLength(1); // not asked meanwhile
    // The page is answered with the re-arm itself: it waits no longer than that.
    expect(await w.node.tick()).toBeLessThanOrEqual(1_000);
    w.advance(1_000);
    await w.node.tick();
    expect(view(w)).toMatchObject({ phase: "joining", joinAnswer: "" });
    expect(ofKind(w.hub.sent(), "Join")).toHaveLength(2);
    w.alpha.admit(w.hub, me, "fleetowner (browser)", w.now());
    await settle(w);
    expect(view(w).phase).toBe("seated");
  });
});

describe("a key delivery handed over again", () => {
  it("puts no RETIRED key back: after a rotation the old key, at the old epoch, is refused — the epoch, the key and the frames seen stand", async () => {
    const w = world();
    await seat(w);
    const me = w.browser.peerId;
    const firstKey = w.alpha.room.key;
    // The host rotates to epoch 2.
    w.alpha.rotateFrame(w.hub, me, w.now(), 2);
    await settle(w);
    w.alpha.rekey(2);
    const second = w.alpha.roomLine(w.hub, me, w.now(), "under the second key");
    await settle(w);
    expect(roomLines(w)).toEqual(["them|Alpha|under the second key"]);
    // The mailbox hands the host's FIRST delivery over again: the key of epoch 1, at epoch 1, sealed for this browser as it was.
    w.alpha.room = new RoomCrypto(ROOM_ID, 1, firstKey);
    const replayed = w.alpha.admissionFor(me, "fleetowner (browser)", { epoch: 1 });
    w.hub.deliver(mailItem(w.alpha.signer, me, replayed, w.now()));
    await settle(w);
    // Still epoch 2: a line under the OLD key is not opened — from a member still holding it (the HOST's own frame under another key would be the room founded again, and is `keyAhead`'s to ask over: its test is in the room's frames); the line seen under the second key is not shown twice.
    const betaRoom = w.beta.room;
    w.beta.room = new RoomCrypto(ROOM_ID, 1, firstKey);
    w.beta.roomLine(w.hub, me, w.now(), "under the first key");
    w.beta.room = betaRoom;
    w.alpha.mail(w.hub, me, { Chat: { frame: second } }, w.now());
    await readAndAnswer(w);
    expect(roomLines(w)).toEqual(["them|Alpha|under the second key"]);
    expect(ofKind(w.hub.sent(), "Join")).toHaveLength(2); // and nothing asked the host for a key
    // The same delivery again, with the key held: nothing changes either.
    w.alpha.rekey(2);
    w.alpha.admit(w.hub, me, "fleetowner (browser)", w.now());
    await settle(w);
    w.alpha.roomLine(w.hub, me, w.now(), "still the second key");
    await settle(w);
    expect(roomLines(w).at(-1)).toBe("them|Alpha|still the second key");
    // A key that was never retired IS taken — the host re-founds the room under a new one, at whatever epoch.
    const third = w.random(32);
    w.alpha.room = new RoomCrypto(ROOM_ID, 1, third);
    w.alpha.admit(w.hub, me, "fleetowner (browser)", w.now());
    await settle(w);
    w.alpha.roomLine(w.hub, me, w.now(), "under the third key");
    await settle(w);
    expect(roomLines(w).at(-1)).toBe("them|Alpha|under the third key");
    // …and the one it replaced is retired with that: handed over again, it puts nothing back.
    w.alpha.room = new RoomCrypto(ROOM_ID, 2, new Uint8Array(32).fill(4));
    w.alpha.admit(w.hub, me, "fleetowner (browser)", w.now());
    await settle(w);
    w.alpha.roomLine(w.hub, me, w.now(), "under the second key again");
    await readAndAnswer(w);
    expect(roomLines(w).at(-1)).toBe("them|Alpha|under the third key");
  });

  it("retired keys are kept at the most 32: the key of 33 rotations ago is let go", async () => {
    const w = world();
    await seat(w);
    const me = w.browser.peerId;
    const keys: Uint8Array[] = [w.alpha.room.key];
    const rotations = RETIRED_KEYS_MAX + 1;
    for (let epoch = 2; epoch <= rotations + 1; epoch++) {
      w.alpha.rotateFrame(w.hub, me, w.now(), epoch);
      await settle(w);
      w.alpha.rekey(epoch);
      keys.push(w.alpha.room.key);
    }
    const lineUnder = (key: Uint8Array, text: string): void => {
      w.alpha.room = new RoomCrypto(ROOM_ID, 1, key);
      w.alpha.roomLine(w.hub, me, w.now(), text);
    };
    // The oldest key still kept is refused: the line under it is not shown.
    w.alpha.room = new RoomCrypto(ROOM_ID, 1, at(keys, 1));
    w.hub.deliver(mailItem(w.alpha.signer, me, w.alpha.admissionFor(me, "fleetowner (browser)", { epoch: 1 }), w.now()));
    await settle(w);
    lineUnder(at(keys, 1), "the key of 32 rotations ago");
    await readAndAnswer(w);
    expect(roomLines(w)).toEqual([]);
    // The very first one is past the bound now: taken (at the epoch it names), as any key never retired is.
    w.alpha.room = new RoomCrypto(ROOM_ID, 1, at(keys, 0));
    w.hub.deliver(mailItem(w.alpha.signer, me, w.alpha.admissionFor(me, "fleetowner (browser)", { epoch: 1 }), w.now()));
    await settle(w);
    lineUnder(at(keys, 0), "the first key, past the bound");
    await settle(w);
    expect(roomLines(w).at(-1)).toBe("them|Alpha|the first key, past the bound");
  });

  it("what a page RETIRED is remembered past a reload: a node that starts on the same storage refuses a key the last one retired — before a fresh seat too", async () => {
    const kept: string[] = [];
    const store: RetiredStore = {
      load: () => [...kept],
      save: (digests) => {
        kept.length = 0;
        kept.push(...digests);
      },
    };
    const first = world({ retired: store });
    await seat(first);
    const me = first.browser.peerId;
    const firstKey = first.alpha.room.key;
    first.alpha.rotateFrame(first.hub, me, first.now(), 2);
    await settle(first);
    // Kept by digest — 64 hex characters, nothing of the key.
    expect(kept).toEqual([hex(sha256(firstKey))]);
    // The page is loaded again: another node, the same browser, the same storage.
    const again = world({ retired: store });
    await again.node.tick(); // the Join
    // The mailbox hands the key the last page retired over again, as the next delivery: refused.
    again.hub.deliver(mailItem(again.alpha.signer, me, deliveryOf(again, again.alpha, firstKey, 1), again.now()));
    await settle(again);
    expect(view(again).phase).toBe("joining");
    // The host's own answer — the key the room is under: seated, and what is sent under it shows.
    again.alpha.rekey(2);
    again.alpha.admit(again.hub, me, "fleetowner (browser)", again.now());
    await settle(again);
    expect(view(again).phase).toBe("seated");
    again.alpha.roomLine(again.hub, me, again.now(), "under the second key");
    await settle(again);
    expect(roomLines(again)).toEqual(["them|Alpha|under the second key"]);
    // And the retired one, handed over again now that this browser is seated: refused still.
    again.hub.deliver(mailItem(again.alpha.signer, me, deliveryOf(again, again.alpha, firstKey, 1), again.now()));
    await settle(again);
    again.alpha.room = new RoomCrypto(ROOM_ID, 1, firstKey);
    again.alpha.roomLine(again.hub, me, again.now(), "under the retired key");
    await readAndAnswer(again);
    expect(roomLines(again)).toEqual(["them|Alpha|under the second key"]);
  });

  it("kept under the USER's name, in a storage that never learns the room's id — through a sign-in, and unchanged at sign-out", async () => {
    const kept = new Map<string, string>();
    const store = retiredIn(
      {
        getItem: (key) => kept.get(key) ?? null,
        setItem: (key, value) => void kept.set(key, value),
      },
      "fleetowner",
    );
    const w = world({ retired: store });
    kept.set("msw.remote.chat-identity.v1", "ff".repeat(32)); // what a sign-in leaves beside it
    await seat(w);
    expect([...kept.keys()]).toEqual(["msw.remote.chat-identity.v1"]); // nothing retired yet: nothing of it kept
    const firstKey = w.alpha.room.key;
    w.alpha.rotateFrame(w.hub, w.browser.peerId, w.now(), 2);
    await settle(w); // a key retired: kept — by digest, under the user's name
    expect([...kept.keys()]).toEqual(["msw.remote.chat-identity.v1", "msw.remote.retired-room-keys.v1:fleetowner"]);
    expect(kept.get("msw.remote.retired-room-keys.v1:fleetowner")).toBe(JSON.stringify([hex(sha256(firstKey))]));
    // Sign-out: the node closes. Nothing more is written; and no storage key carries the room's id, which the password derives.
    w.node.close();
    expect([...kept.keys()]).toEqual(["msw.remote.chat-identity.v1", "msw.remote.retired-room-keys.v1:fleetowner"]);
    for (const key of kept.keys()) {
      expect(key, key).not.toContain(ROOM);
      expect(key, key).not.toMatch(/[0-9a-f]{32}/);
    }
  });
});

describe("the seat's key retires with the seat", () => {
  it("the host LEFT and founded the room again under a lower epoch: the key of the seat that ended is refused when the mailbox hands it over again — a line under the new key shows", async () => {
    const w = world();
    await seat(w);
    const me = w.browser.peerId;
    // Seated on the first key; the host rotates to the second, at epoch 2.
    w.alpha.rotateFrame(w.hub, me, w.now(), 2);
    await settle(w);
    w.alpha.rekey(2);
    const secondKey = w.alpha.room.key;
    w.alpha.roomLine(w.hub, me, w.now(), "under the second key");
    await settle(w);
    expect(roomLines(w)).toEqual(["them|Alpha|under the second key"]);
    // The host leaves: unseated — and the session still names it, so it is asked again.
    w.alpha.mail(w.hub, me, { Leave: { room_id_hex: ROOM } }, w.now());
    await settle(w);
    expect(view(w)).toMatchObject({ phase: "joining", joinAnswer: "the host left" });
    await settle(w);
    await flushOut(w); // the Join of that ask is out
    const joins = ofKind(w.hub.sent(), "Join").length;
    // The same host founded the room again: a third key, at epoch 1 — a fresh seat.
    const thirdKey = w.random(32);
    w.alpha.room = new RoomCrypto(ROOM_ID, 1, thirdKey);
    w.alpha.admit(w.hub, me, "fleetowner (browser)", w.now());
    await settle(w);
    expect(view(w).phase).toBe("seated");
    // The mailbox hands the rotation's delivery over again: the second key, at epoch 2.
    w.hub.deliver(mailItem(w.alpha.signer, me, deliveryOf(w, w.alpha, secondKey, 2), w.now()));
    await settle(w);
    // Not adopted. Were it, the room's frames — at epoch 1 — would not be newer, nothing would ask for the key again, and nothing would show from then on.
    w.alpha.roomLine(w.hub, me, w.now(), "under the third key");
    await readAndAnswer(w);
    expect(roomLines(w).at(-1)).toBe("them|Alpha|under the third key");
    expect(ofKind(w.hub.sent(), "Join")).toHaveLength(joins); // nothing had to ask the host for a key
  });

  it("the host MOVED — the session names another computer: the key of the seat that ended is retired just the same", async () => {
    const w = world();
    await seat(w);
    const me = w.browser.peerId;
    w.alpha.rotateFrame(w.hub, me, w.now(), 2);
    await settle(w);
    w.alpha.rekey(2);
    const secondKey = w.alpha.room.key;
    // The session names Beta the host: the seat under Alpha is let go, and Beta is asked.
    w.setSession({ ...w.session, roomHost: { peerId: w.beta.peer, publicKeyB64: w.beta.identity.publicKeyB64 } });
    await settle(w);
    expect(view(w).phase).toBe("joining");
    // Beta seats this browser under a key of its own, at epoch 1.
    const thirdKey = w.random(32);
    w.beta.room = new RoomCrypto(ROOM_ID, 1, thirdKey);
    w.beta.admit(w.hub, me, "fleetowner (browser)", w.now());
    await settle(w);
    expect(view(w).phase).toBe("seated");
    // A delivery of the key the seat under Alpha ended on — at epoch 2, by the host vouched for now (it held that key, as a member): refused.
    w.hub.deliver(mailItem(w.beta.signer, me, deliveryOf(w, w.beta, secondKey, 2), w.now()));
    await settle(w);
    w.beta.roomLine(w.hub, me, w.now(), "under Beta's key");
    await readAndAnswer(w);
    expect(roomLines(w)).toEqual(["them|Beta|under Beta's key"]);
  });

  it("BEFORE a fresh seat too: the host's Leave handed over again unseats this browser — and a retired key handed over as the next delivery seats it under nothing", async () => {
    const w = world();
    await seat(w);
    const me = w.browser.peerId;
    const firstKey = w.alpha.room.key;
    w.alpha.rotateFrame(w.hub, me, w.now(), 2);
    await settle(w);
    w.alpha.rekey(2);
    w.alpha.roomLine(w.hub, me, w.now(), "under the second key");
    await settle(w);
    // The mailbox hands the host's Leave over again: unseated, and the host asked from the start.
    w.alpha.mail(w.hub, me, { Leave: { room_id_hex: ROOM } }, w.now());
    await settle(w);
    expect(view(w).phase).toBe("joining");
    await settle(w);
    await flushOut(w);
    // The next delivery is swapped for the FIRST one — the key of epoch 1, which the rotation retired: not seated under it, and nothing under it shows.
    w.hub.deliver(mailItem(w.alpha.signer, me, deliveryOf(w, w.alpha, firstKey, 1), w.now()));
    await settle(w);
    expect(view(w).phase).toBe("joining");
    w.alpha.room = new RoomCrypto(ROOM_ID, 1, firstKey);
    w.alpha.roomLine(w.hub, me, w.now(), "under the retired key");
    await readAndAnswer(w);
    expect(view(w).phase).toBe("joining");
    expect(roomLines(w).at(-1)).toBe("them|Alpha|under the second key");
    // The host's own answer — a key this browser never retired: seated under it.
    const thirdKey = w.random(32);
    w.alpha.room = new RoomCrypto(ROOM_ID, 1, thirdKey);
    w.alpha.admit(w.hub, me, "fleetowner (browser)", w.now());
    await settle(w);
    expect(view(w).phase).toBe("seated");
    w.alpha.roomLine(w.hub, me, w.now(), "under the third key");
    await settle(w);
    expect(roomLines(w).at(-1)).toBe("them|Alpha|under the third key");
  });
});

describe("the account's list is bounded", () => {
  const notKnown = (name: string): string => `${name} is not known — the account has not answered for a while.`;

  it("three failed asks in a row: the computers are NOT known — their boxes closed, said — and known again once it answers", async () => {
    const w = world();
    await seat(w);
    w.answerWith(500);
    await settle(w); // the first
    expect(view(w).problem).toBe("the account answered 500");
    expect(at(view(w).machines, 0).reachable).toBe(true); // held by its last good answer, twice more
    w.advance(30_000);
    await settle(w); // the second
    expect(at(view(w).machines, 0).reachable).toBe(true);
    w.advance(30_000);
    await settle(w); // the third
    expect(view(w).machines.map((m) => [m.name, m.online, m.reachable, m.reason])).toEqual([
      ["Alpha", true, false, notKnown("Alpha")],
      ["Beta", true, false, notKnown("Beta")],
    ]);
    expect(view(w).problem).toBe("the account answered 500");
    for (const act of [() => w.node.sendPrivateText("inst-alpha", "x"), () => w.node.askAgent("inst-alpha", "x"), () => w.node.stopAsks("inst-alpha")]) {
      expect(act()).toEqual({ ok: false, reason: notKnown("Alpha") });
    }
    expect(panesFor(view(w), w.node, "inst-alpha", w.now(), nobodyActed).map((p) => [p.canSend, p.note])).toEqual([
      [false, notKnown("Alpha")],
      [false, notKnown("Alpha")],
    ]);
    w.setSession(w.session);
    await settle(w);
    expect(view(w).problem).toBe("");
    expect(view(w).machines.map((m) => m.reachable)).toEqual([true, true]);
  });

  it("or five minutes since its last good answer: one failed ask past that is enough", async () => {
    const w = world();
    await seat(w);
    w.advance(6 * 60_000); // the tab slept: the clock jumped, nothing was asked meanwhile
    w.answerWith(0);
    await settle(w);
    expect(view(w).problem).toBe("the account did not answer");
    expect(at(view(w).machines, 0)).toMatchObject({ reachable: false, reason: notKnown("Alpha") });
  });

  it("not known because the account would not carry this browser's registration again: each pane says THAT — not that the account did not answer", async () => {
    const w = world();
    await seat(w);
    w.setSession({ ...w.session, browser: null, machines: [] });
    w.registerStatus = 429;
    await settle(w); // registered once, refused: the first failure
    w.advance(30_000);
    await settle(w); // the second: not asked yet, a minute not having passed
    w.advance(30_000);
    await settle(w); // the third: asked again, refused again
    expect(w.registrations).toBe(2);
    const notKnown = (name: string): string => `${name} is not known — the account asked this browser to wait a minute before it registers again.`;
    expect(view(w).problem).toBe("the account asked this browser to wait a minute before it registers again — it is tried again then");
    expect(view(w).machines.map((m) => [m.reachable, m.reason])).toEqual([
      [false, notKnown("Alpha")],
      [false, notKnown("Beta")],
    ]);
    expect(w.node.sendPrivateText("inst-alpha", "x")).toEqual({ ok: false, reason: notKnown("Alpha") });
    expect(panesFor(view(w), w.node, "inst-alpha", w.now(), nobodyActed).map((p) => [p.canSend, p.note])).toEqual([
      [false, notKnown("Alpha")],
      [false, notKnown("Alpha")],
    ]);
    // Taken at last: known again, and nothing said.
    w.registerStatus = 200;
    w.onRegister = () => w.setSession(w.session);
    await w.run(61_000);
    expect(w.registrations).toBe(3);
    expect(view(w).machines.map((m) => [m.reachable, m.reason])).toEqual([
      [true, ""],
      [true, ""],
    ]);
  });

  it("…and when its answer still carries no record of this browser, the panes say that", async () => {
    const w = world();
    await seat(w);
    w.setSession({ ...w.session, browser: null, machines: [] });
    w.registerStatus = 500;
    await settle(w); // the first: asked, refused
    w.advance(10_000);
    await settle(w); // the second, inside the minute: not asked again — said, counted
    w.advance(10_000);
    await settle(w); // the third
    expect(w.registrations).toBe(1);
    expect(view(w).problem).toBe("the account no longer carries this browser's registration — registering again");
    expect(view(w).machines.map((m) => m.reason)).toEqual([
      "Alpha is not known — the account no longer carries this browser's registration.",
      "Beta is not known — the account no longer carries this browser's registration.",
    ]);
  });
});

// ------------------------------------------------- a mailbox that refuses to be asked

/** When the hub was asked to register this browser, from T0. */
const registrationsAt = (w: World): number[] => w.hub.regTimes.map((t) => t - T0);

describe("while the mailbox refuses its registration", () => {
  it("it is asked ONCE per back-off window and no faster — 15 s after the first refusal, 30 s from the second on — nothing else is asked, and the sentence stays up", async () => {
    const w = world(); // a host is named: a Join waits to go out the moment the registration stands
    expect(w.node.sendPrivateText("inst-alpha", "typed first")).toEqual({ ok: true }); // a word waits behind the registration too
    w.hub.regStatus = 503;
    expect(await w.node.tick()).toBe(TIMING.registerBackoffFirstMs); // t = 0: tried once, refused — and the page is told to wait the whole back-off, queued mail notwithstanding
    expect(view(w).problem).toBe("the chat's mailbox refused the registration (503)");
    await w.run(TIMING.registerBackoffFirstMs - 1);
    expect(registrationsAt(w)).toEqual([0]);
    w.advance(1);
    await w.node.tick(); // t = 15 s: the second try
    await w.run(TIMING.registerBackoffMs - 1);
    expect(registrationsAt(w)).toEqual([0, 15_000]);
    w.advance(1);
    await w.node.tick(); // t = 45 s: the third
    await w.run(TIMING.registerBackoffMs - 1);
    w.advance(1);
    await w.node.tick(); // t = 75 s: the fourth
    expect(registrationsAt(w)).toEqual([0, 15_000, 45_000, 75_000]);
    // Nothing else was asked of the hub meanwhile — no Join, no drain — and the sentence never left.
    expect(w.hub.log).toEqual(["reg", "reg", "reg", "reg"]);
    expect(view(w).problem).toBe("the chat's mailbox refused the registration (503)");
    expect(view(w).phase).toBe("joining");
  });

  it("a mailbox that answers nothing is asked at the same pace", async () => {
    const w = world();
    w.hub.regStatus = 0;
    await w.node.tick();
    expect(view(w).problem).toBe("the chat's mailbox did not answer");
    await w.run(TIMING.registerBackoffFirstMs - 1);
    expect(w.hub.regs).toBe(1);
    w.advance(1);
    await w.node.tick();
    await w.run(TIMING.registerBackoffMs - 1);
    expect(registrationsAt(w)).toEqual([0, 15_000]);
  });

  it("never sooner than the hub's Retry-After says: a long one is waited whole, a short one does not shorten the back-off", async () => {
    const w = world();
    w.hub.regStatus = 503;
    w.hub.regRetryAfterMs = 120_000;
    await w.node.tick(); // t = 0: refused, and told to wait two minutes
    await w.run(119_999);
    expect(w.hub.regs).toBe(1);
    w.hub.regRetryAfterMs = 5_000; // the next answer will ask for five seconds only
    w.advance(1);
    await w.node.tick(); // t = 120 s: tried again — the second refusal
    await w.run(29_999); // five seconds would be t = 125 s: not tried
    expect(w.hub.regs).toBe(2);
    w.advance(1);
    await w.node.tick(); // t = 150 s: the second refusal's thirty seconds
    expect(registrationsAt(w)).toEqual([0, 120_000, 150_000]);
  });

  it("one wake by the person may try once more at once — once inside each back-off, and no more until it ran its course", async () => {
    const w = world();
    w.hub.regStatus = 503;
    await w.node.tick(); // t = 0: refused
    w.advance(3_000);
    w.node.personWoke(); // the tab was shown again
    await w.node.tick(); // t = 3 s: the wake's try — refused
    expect(registrationsAt(w)).toEqual([0, 3_000]);
    // The back-off that try opened grants none of its own: a wake and an action change nothing…
    w.advance(2_000);
    w.node.personWoke();
    w.node.pick("inst-alpha");
    await w.node.tick(); // t = 5 s
    expect(w.hub.regs).toBe(2);
    await w.run(27_999); // …and nothing until it ran its course.
    expect(w.hub.regs).toBe(2);
    w.advance(1);
    await w.node.tick(); // t = 33 s: the next try came by the clock
    expect(registrationsAt(w)).toEqual([0, 3_000, 33_000]);
    // The back-off THAT refusal opened has its one try to give still.
    w.advance(7_000);
    w.node.personWoke();
    await w.node.tick(); // t = 40 s
    expect(registrationsAt(w)).toEqual([0, 3_000, 33_000, 40_000]);
    await w.run(29_999);
    w.node.personWoke(); // too late for that one: it had its try
    await w.node.tick();
    expect(w.hub.regs).toBe(4);
    // Taken at last: the count starts over — the next refusal is a first one again (fifteen seconds, not thirty).
    w.hub.regStatus = null;
    w.advance(1);
    await w.node.tick();
    expect(w.hub.regs).toBe(5);
    w.hub.regStatus = 503;
    w.advance(TIMING.registerEveryMs);
    await w.node.tick(); // the minute's registration, refused
    expect(w.hub.regs).toBe(6);
    await w.run(TIMING.registerBackoffFirstMs - 1);
    expect(w.hub.regs).toBe(6);
    w.advance(1);
    await w.node.tick();
    expect(w.hub.regs).toBe(7);
  });

  it("a 429 is a refusal like any other — counted, paused for, and said", async () => {
    const w = world();
    w.hub.regStatus = 429;
    await w.node.tick(); // t = 0
    expect(view(w).problem).toBe("the chat's mailbox asked this browser to wait before trying the registration again (429)");
    await w.run(29_999);
    expect(w.hub.regs).toBe(1); // the hub is counting this address's calls: nothing is asked of it for thirty seconds
    w.hub.regStatus = 503;
    w.advance(1);
    await w.node.tick(); // t = 30 s: the pause is over — refused again, and that is the SECOND refusal
    expect(view(w).problem).toBe("the chat's mailbox refused the registration (503)");
    // Thirty seconds, as for any second refusal — not the fifteen of a first one.
    await w.run(TIMING.registerBackoffMs - 1);
    expect(registrationsAt(w)).toEqual([0, 30_000]);
    w.advance(1);
    await w.node.tick(); // t = 60 s
    expect(registrationsAt(w)).toEqual([0, 30_000, 60_000]);
    expect(w.hub.log).toEqual(["reg", "reg", "reg"]);
  });

  it("the refusal's sentence stays while the mailbox answers a drain, and goes once a registration is taken", async () => {
    const w = world();
    await seat(w); // registered at t = 0, good for two minutes
    w.advance(TIMING.registerEveryMs - 8_000); // t = 120 s
    w.hub.regStatus = 503;
    await settle(w); // the minute's registration: refused — while its drains are still answered
    const said = "the chat's mailbox refused the registration (503)";
    expect(view(w).problem).toBe(said);
    expect(w.hub.drains).toBeGreaterThan(0);
    expect(view(w).phase).toBe("seated"); // the record lives 300 s: seated still, on the registration taken before
    w.advance(TIMING.registerBackoffFirstMs); // t = 135 s
    await settle(w); // a drain is answered again, and the registration refused again: the sentence stays
    expect(view(w).problem).toBe(said);
    w.hub.regStatus = null;
    await w.run(TIMING.registerBackoffMs); // t = 165 s: the next try, at its time — taken
    expect(registrationsAt(w)).toEqual([0, 120_000, 135_000, 165_000]);
    expect(view(w).problem).toBe("");
  });

  it("a drain the mailbox refuses is asked again no sooner than 30 s — and never sooner than its Retry-After", async () => {
    const w = world();
    await seat(w);
    w.hub.drainStatus = 503;
    await settle(w); // t = 8 s: refused
    const refusedAt = w.hub.drainTimes.at(-1);
    await w.run(TIMING.retryFailureMs - 1);
    expect(w.hub.drainTimes.at(-1)).toBe(refusedAt); // one request in the window
    w.hub.drainRetryAfterMs = 90_000;
    w.advance(1);
    await settle(w); // t = 38 s: refused again — this time told to wait ninety seconds
    const againAt = w.hub.drainTimes.at(-1);
    expect(view(w).problem).toBe("the chat's mailbox answered 503");
    await w.run(89_999);
    expect(w.hub.drainTimes.at(-1)).toBe(againAt);
  });

  it("a push the mailbox refuses goes again no sooner than 30 s — and never sooner than its Retry-After", async () => {
    const w = world();
    w.hub.pushStatus = 503;
    w.hub.pushRetryAfterMs = 60_000;
    await w.node.tick(); // t = 0: the registration taken, the Join refused
    expect(w.hub.attempts).toHaveLength(1);
    await w.run(59_999); // the Joins queue up behind it: one request in the window
    expect(w.hub.attempts).toHaveLength(1);
    w.advance(1);
    await w.node.tick(); // t = 60 s
    expect(w.hub.attempts).toHaveLength(2);
  });

  it("a Retry-After of an HOUR waits five minutes, not an hour — the registration's back-off, and a 429's pause", async () => {
    const hour = 60 * 60_000;
    expect(TIMING.retryAfterMaxMs).toBe(5 * 60_000);
    const w = world();
    w.hub.regStatus = 503;
    w.hub.regRetryAfterMs = hour;
    await w.node.tick(); // t = 0: refused, told to wait an hour
    await w.run(TIMING.retryAfterMaxMs - 1);
    expect(registrationsAt(w)).toEqual([0]);
    // The next refusal is a 429, which pauses everything: for five minutes, not an hour.
    w.hub.regStatus = 429;
    w.advance(1);
    await w.node.tick(); // t = 5 min
    expect(registrationsAt(w)).toEqual([0, TIMING.retryAfterMaxMs]);
    await w.run(TIMING.retryAfterMaxMs - 1);
    expect(registrationsAt(w)).toEqual([0, TIMING.retryAfterMaxMs]);
    w.hub.regStatus = null;
    await w.run(1); // t = 10 min: asked again, and taken
    expect(registrationsAt(w)).toEqual([0, TIMING.retryAfterMaxMs, 2 * TIMING.retryAfterMaxMs]);
  });

  it("…and a refused drain's or push's retry: five minutes, not an hour", async () => {
    const hour = 60 * 60_000;
    const d = world();
    await seat(d);
    d.hub.drainStatus = 503;
    d.hub.drainRetryAfterMs = hour;
    await settle(d); // t = 8 s: refused, told to wait an hour
    const refusedAt = at(d.hub.drainTimes, d.hub.drainTimes.length - 1);
    await d.run(TIMING.retryAfterMaxMs - 1);
    expect(d.hub.drainTimes.at(-1)).toBe(refusedAt);
    d.hub.drainStatus = null;
    await d.run(1); // five minutes after the refusal: asked again
    expect(d.hub.drainTimes.at(-1)).toBe(refusedAt + TIMING.retryAfterMaxMs);
    const p = world();
    p.hub.pushStatus = 503;
    p.hub.pushRetryAfterMs = hour;
    await p.node.tick(); // t = 0: the registration taken, the Join refused — told to wait an hour
    expect(p.hub.attempts).toHaveLength(1);
    await p.run(TIMING.retryAfterMaxMs - 1);
    expect(p.hub.attempts).toHaveLength(1);
    p.hub.pushStatus = null;
    await p.run(1); // t = 5 min
    expect(p.hub.attempts).toHaveLength(2);
  });
});

describe("what is said of the site's refusals", () => {
  it("a registration the hub REFUSES is said — each refusal in its sentence — and nothing is mailed until it is taken", async () => {
    const w = world();
    w.hub.regStatus = 400;
    await w.node.tick(); // t = 0
    expect(view(w).problem).toBe("the chat's mailbox refused the registration — this device's clock may be off");
    expect(w.hub.pushes).toEqual([]); // not registered: no Join goes out
    w.hub.regStatus = 500;
    await w.run(TIMING.registerBackoffFirstMs); // t = 15 s: the second try
    expect(view(w).problem).toBe("the chat's mailbox refused the registration (500)");
    w.hub.regStatus = 0;
    await w.run(TIMING.registerBackoffMs); // t = 45 s: the third
    expect(view(w).problem).toBe("the chat's mailbox did not answer");
    expect(w.hub.pushes).toEqual([]);
    w.hub.regStatus = null;
    await w.run(TIMING.registerBackoffMs); // t = 75 s: taken — the Join goes out in that very round
    expect(view(w).problem).toBe("");
    expect(ofKind(w.hub.sent(), "Join").length).toBeGreaterThan(0);
    expect(Math.min(...w.hub.pushTimes) - T0).toBe(75_000);
    expect(registrationsAt(w)).toEqual([0, 15_000, 45_000, 75_000]);
  });

  it("a drain refused for its TIME is the clock's problem — said so, not 'answered 400' — and over once a drain goes through", async () => {
    const w = world();
    await seat(w);
    w.hub.drainStatus = 400;
    w.hub.drainClockOff = true;
    await settle(w);
    expect(view(w).problem).toBe(CLOCK_OFF);
    expect(view(w).problem).not.toMatch(/400/);
    w.hub.drainStatus = null;
    w.hub.drainClockOff = false;
    await settle(w);
    expect(view(w).problem).toBe("");
  });

  it("the account's room is another's", () => {
    expect(ROOM_MISMATCH).toBe("This account's computers are still in its previous room — sign in on one of them first.");
  });

  it("what is mailed carries the SITE's time once the hub said it — the hub judges an item's time by its own clock — and this device's until then", async () => {
    const w = world();
    await w.node.tick(); // the registration, the Join — at the device's time: the hub said nothing of its own yet
    expect(w.hub.sentItems().map((item) => item.ts_ms)).toEqual([w.now()]);
    // The device's clock is a day AHEAD of the site's (a dead battery's reset): from the hub's word on, what goes out is stamped on the site's.
    const site = w.now() - 86_400_000;
    w.hub.siteOffsetMs = -86_400_000;
    await seat(w); // t = 8 s: the Join again, at the site's time
    expect(w.hub.sentItems().map((item) => item.ts_ms)).toEqual([w.now() - 8_000, site + 8_000]);
    for (const item of w.hub.sentItems()) expect(verifyMailItem(item)).toBe(w.browser.peerId); // each signed over the time it carries
    // The Leave at the end too.
    w.node.close();
    const beacon = JSON.parse(await at(w.beacons, 0).data.text()) as { items: MailItem[] };
    expect(at(beacon.items, 0).ts_ms).toBe(site + 8_000);
  });
});

describe("the session no longer carries this browser's registration", () => {
  const NO_REGISTRATION = "the account no longer carries this browser's registration — registering again";

  it("no record: this browser registers again, the session is read behind it, and the node goes on — what it held stood, and nothing is left unsaid", async () => {
    const w = world();
    await seat(w);
    const registered = w.session;
    w.setSession({ ...registered, browser: null, machines: [] }); // signed in again elsewhere: no record, and no computer of the room without it
    w.onRegister = () => w.setSession(registered);
    await settle(w);
    expect(w.registrations).toBe(1);
    expect(view(w)).toMatchObject({ phase: "seated", problem: "" });
    expect(view(w).machines.map((m) => m.installationId)).toEqual(["inst-alpha", "inst-beta"]);
    await w.run(90_000);
    expect(w.registrations).toBe(1); // registered once: it is no failure that repeats
  });

  it("a record naming ANOTHER peer: the same", async () => {
    const w = world();
    await seat(w);
    const registered = w.session;
    const record = registered.browser;
    if (!record) throw new Error("the world's session carries no record");
    w.setSession({ ...registered, browser: { ...record, peerId: w.nobody.peer } });
    w.onRegister = () => w.setSession(registered);
    await settle(w);
    expect(w.registrations).toBe(1);
    expect(view(w)).toMatchObject({ phase: "seated", problem: "" });
  });

  it("a session ADOPTED without one — a start whose registration lost the race the account calls retryable: the node registers at once, and reads the session behind it", async () => {
    const w = world();
    const registered = w.session;
    const adopted: BrowserSession = { ...registered, browser: null, machines: [] }; // no record, and no computer of the room without it
    let answer = adopted;
    let registrations = 0;
    const node = new RemoteNode({
      now: w.now,
      identity: w.browser,
      accountRoom: { effectiveGk: new Uint8Array(32), roomHex: ROOM },
      userName: "fleetowner",
      hub: w.hub,
      session: {
        fetch: async () => ({ status: 200, session: answer }),
        register: async () => {
          registrations++;
          answer = registered;
          return 200;
        },
      },
      sendBeacon: () => true,
      randomBytes: w.random,
      emit: () => undefined,
    } satisfies RemoteNodeDeps);
    node.adoptSession(adopted);
    for (let hop = 0; hop < 20; hop++) await Promise.resolve(); // the registration behind the adoption, and its read
    expect(registrations).toBe(1);
    expect(node.read().machines.map((m) => m.installationId)).toEqual(["inst-alpha", "inst-beta"]);
    expect(node.read().problem).toBe("");
    await node.tick();
    expect(registrations).toBe(1); // registered: no failure that repeats
  });

  it("the account's retryable refusal — 409, two holders of one key in the same instant — is said so, and asked again a minute later", async () => {
    const w = world();
    await seat(w);
    w.setSession({ ...w.session, browser: null });
    w.registerStatus = 409;
    await settle(w);
    expect(w.registrations).toBe(1);
    expect(view(w).problem).toBe("the account says another session registered this browser's identity in the same instant — it is tried again in a minute");
    expect(view(w).phase).toBe("seated");
    await w.run(59_000);
    expect(w.registrations).toBe(1);
    await w.run(2_000);
    expect(w.registrations).toBe(2);
  });

  it("a refusal is said, and asked again no sooner than a minute later; it counts against the list's bound; a 401 is the session's end", async () => {
    const w = world();
    await seat(w);
    const registered = w.session;
    w.setSession({ ...registered, browser: null });
    w.registerStatus = 429;
    await settle(w);
    expect(w.registrations).toBe(1);
    expect(view(w).problem).toBe("the account asked this browser to wait a minute before it registers again — it is tried again then");
    // What it held stood: seated, Alpha usable.
    expect(view(w).phase).toBe("seated");
    expect(at(view(w).machines, 0).reachable).toBe(true);
    // Thirty seconds on the answer still carries no registration: said, counted — not asked again yet.
    w.registerStatus = 500;
    await w.run(30_000);
    expect(w.registrations).toBe(1);
    expect(view(w).problem).toBe(NO_REGISTRATION);
    expect(at(view(w).machines, 0).reachable).toBe(true);
    // The third such answer: not known — and the pane says what the account did, not that it did not answer.
    await w.run(30_000);
    expect(at(view(w).machines, 0).reason).toBe("Alpha is not known — the account refused to register this browser again (500).");
    expect(w.registrations).toBe(2); // a minute after the first: asked again
    expect(view(w).problem).toBe("the account refused to register this browser again (500)");
    // Taken at last: read behind it, known again, said over.
    w.registerStatus = 200;
    w.onRegister = () => w.setSession(registered);
    await w.run(61_000);
    expect(w.registrations).toBe(3);
    expect(view(w).problem).toBe("");
    expect(view(w).machines.map((m) => m.reachable)).toEqual([true, true]);
    // The record goes again, and the account session itself is gone when asked: the page is told.
    w.setSession({ ...registered, browser: null });
    w.registerStatus = 401;
    await w.run(61_000);
    expect(w.registrations).toBe(4);
    expect(view(w).signedOut).toBe(true);
  });
});

describe("a stop to a Deeparzak before 0.21.0", () => {
  const NEEDS = "— it needs 0.21.0 or later to be stopped from here";

  it("is refused in the app's own sentence, and nothing is sent", async () => {
    const w = world();
    await seat(w);
    const me = w.browser.peerId;
    w.setSession({ ...w.session, machines: [w.alpha.machine({ appVersion: "0.20.3" }), w.beta.machine()] });
    await settle(w);
    expect(w.node.askAgent("inst-alpha", "a task")).toEqual({ ok: true });
    const ask = await flushOut(w);
    w.alpha.takeInvite(me, inviteOf(at(ask, 0)));
    expect(w.node.stopAsks("inst-alpha")).toEqual({ ok: false, reason: `Alpha still runs Deeparzak 0.20.3 ${NEEDS}` });
    expect(stopState(talkOf(w), w.now())).toBe("idle"); // no stop is in flight
    await readAndAnswer(w);
    // Only the ask ever went to that computer: no stop.
    const roles = ofKind(w.hub.sentTo(w.alpha.peer), "Chat").map((e) => readAgent(w.alpha.openDmFrame(frameOf(e)))?.role);
    expect(roles).toEqual(["ask"]);
    expect(talkOf(w).asks).toBe(1); // the ask is outstanding still
  });

  it("a build that named no version, or one of no shape as the apps name theirs, is of an unknown version", async () => {
    const w = world();
    await seat(w);
    w.node.askAgent("inst-alpha", "a task");
    for (const appVersion of [null, "unknown", "0.21.x"]) {
      w.setSession({ ...w.session, machines: [w.alpha.machine({ appVersion }), w.beta.machine()] });
      await settle(w);
      expect(w.node.stopAsks("inst-alpha")).toEqual({ ok: false, reason: `Alpha still runs a Deeparzak of an unknown version ${NEEDS}` });
    }
    // "0.21" is "0.21.0": stopped.
    w.setSession({ ...w.session, machines: [w.alpha.machine({ appVersion: "0.21" }), w.beta.machine()] });
    await settle(w);
    expect(w.node.stopAsks("inst-alpha")).toEqual({ ok: true, count: 1 });
  });
});

describe("a host's key as the session gives it", () => {
  it("is the hub's record — a 36-byte protobuf; the raw 32 bytes are no host to this browser", async () => {
    const w = world();
    w.setSession({ ...w.session, roomHost: { peerId: w.alpha.peer, publicKeyB64: w.alpha.identity.publicKeyRawB64 } });
    await settle(w);
    await w.run(60_000);
    expect(w.hub.pushes).toEqual([]);
    w.setSession(w.session);
    await settle(w);
    expect(ofKind(w.hub.sent(), "Join")).toHaveLength(1);
  });
});

describe("a stop ends when the thread moves", () => {
  it("by the line's ID, not its place: an answer that keeps Arzak's pane at its lines cap ends the stop all the same", async () => {
    const w = world();
    await seat(w);
    const me = w.browser.peerId;
    expect(w.node.askAgent("inst-alpha", "task")).toEqual({ ok: true });
    const call = at(talkOf(w).agent.lines, 0).id;
    w.alpha.takeInvite(me, inviteOf(at(await flushOut(w), 0))); // Alpha holds the conversation's key from now on
    // The pane fills to its cap of 500 lines behind that ask.
    let full = talkOf(w);
    for (let i = 0; full.agent.lines.length < LINES_KEPT_MAX; i++) {
      full = withLine(full, "agent", { id: `pad-${i}`, ts: w.now(), side: "them", name: "", body: "…" });
    }
    view(w).talks.set("inst-alpha", full);
    expect(w.node.stopAsks("inst-alpha")).toEqual({ ok: true, count: 1 });
    expect(stopState(talkOf(w), w.now())).toBe("stopping");
    w.alpha.dmAgent(w.hub, me, w.now(), said("reply", call, "stopped", w.now()));
    await settle(w);
    // At the cap the oldest line is let go: as many lines as before — but another is last.
    expect(talkOf(w).agent.lines).toHaveLength(LINES_KEPT_MAX);
    expect(at(talkOf(w).agent.lines, LINES_KEPT_MAX - 1).id).toBe(call);
    expect(stopState(talkOf(w), w.now())).toBe("idle");
  });
});
