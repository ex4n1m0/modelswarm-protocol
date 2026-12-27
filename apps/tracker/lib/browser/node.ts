// The browser's node: a mailbox-only member of the account's room, and the
// direct conversations with the account's computers. The counterpart of the
// app's chat node (onlyhumans-core net.rs + rooms.rs, human_chat.rs) with
// everything a browser cannot do taken out: no listener, no addresses, no
// dialing — every envelope travels through the site's sealed mailbox (the
// hub's /api/hub/*), and a browser never hosts.
//
// WHAT IT DOES, on one clock (tests drive a fake one):
//   - registers at the hub every 120 s (the drain needs the record, which
//     lives 300 s), and reads the session every 30 s (the app, since 0.22.0,
//     reads its own list every 60 s); a session that carries no registration of
//     THIS browser (signed in again elsewhere) is registered again — at most
//     once a minute — and read behind it, and a list the account stopped
//     answering for (three failed asks, or five minutes) is not known;
//   - asks nothing of a mailbox that refuses: a registration it refuses (any
//     answer but 200, a 429 and a 503 included) is tried again after 15 s the
//     first time, after 30 s from the second on, never sooner than its
//     `Retry-After` says (five minutes at the most, whatever it says) — one
//     try more at once for a wake by the person, and the sentence of the
//     refusal stays up meanwhile. A refused drain or push waits 30 s, never
//     less than `Retry-After`; a 429 holds everything;
//   - mails a Join to the room's host — re-sent every 5 s, at most 24 times
//     — and is seated by that host's KeyDelivery; twenty-four sends and no
//     seat an answer's time later is "refused", a "room-sealed" answer is "sealed"
//     for five minutes, then asked again from the start (net.rs). A room a
//     key ahead of this browser — a frame of a newer epoch from the host or
//     from a computer of the account, or the host's own frame under another
//     key — is asked for that key, and when none comes within thirty seconds
//     the room's box is closed: nothing is sealed under the old key until
//     the host's word comes (a new key, a new epoch, a rotation — or the key
//     held, which is the room's then);
//   - opens a direct conversation with a computer the person picks, by the
//     core's rule that only the LOWER peer id mints the key (rooms.rs
//     `start_dm`): a browser whose id is the higher asks the computer for the
//     conversation (`unknown-room:<hex>`) and sends its first frame only
//     once the invite came back — one extra leg; the invite goes out before
//     every frame, as the app sends it;
//   - drains adaptively: every 8 s while a conversation is active, every 30 s
//     when idle; after a 429 from the hub, nothing for 30 s. The hub stamps
//     its answers with its own time: the difference is kept and applied to
//     every timestamp this browser signs.
//
// WHAT IT ADMITS, fail closed — each rule has a test of its own:
//   - a mailbox item only whole, addressed to this browser, signed, and by
//     the key that derives the sender's id (hub.rs verify_mail_item);
//   - a key delivery only from the host this browser asked, and only while
//     the session lists that host as a computer whose chat identity proves
//     itself; a Members or Rotate frame only from that host; never a key
//     this browser retired — seated or not, whatever epoch the delivery
//     offers. A seat that ends retires its key, and what a page before this
//     one retired is read back at the start (lib/browser/retired.ts);
//   - a room frame only under the room key, from the peer it names as its
//     sender, once;
//   - a direct frame only from a computer the session lists with a proving
//     identity — from nobody while that list is not known —, only in the
//     pair's own conversation, naming that computer as its sender, once; an
//     invite only from such a computer, only for the pair's own conversation,
//     sealed for this browser;
//   - an agent's answer only for a call this browser made to that computer,
//     and once; an ask or a stop that arrives wakes nothing here;
//   - a stop only to a Deeparzak from 0.21.0 (agent_dm.rs `too_old_to_stop`):
//     before that, it is refused in the app's own words and nothing is sent;
//   - the session's word about the room is a cross-check, made before any
//     of that answer is used: this browser's OWN room id must end with the
//     eight characters the account names (null crosses nothing); when it
//     does not, the node stops for good and sends nothing.
//
// The account key and every room key live in this object's memory and are
// wiped when the node closes. Of a room key, only the digest of one this
// browser RETIRED may outlive the page (lib/browser/retired.ts). Nothing here
// logs.

import { sha256 } from "@noble/hashes/sha2.js";
import {
  DM_FRAME_MAX_B64,
  HUB_INBOX_BATCH_MAX,
  JOIN_REFUSED,
  KIND,
  MAIL_ITEM_MAX_JSON,
  MAIL_ITEMS_MAX,
  RETRY_AFTER_MAX_MS,
  RoomCrypto,
  b64,
  buildJoin,
  bytesEqual,
  dmRoomHex,
  ed25519RawFromProtobuf,
  fromUtf8,
  hex,
  isPeerId,
  leaveMailItem,
  mailItem,
  openRoomKey,
  parseEnvelope,
  peerIdFromPublic,
  publicKeyFromPeerId,
  sanitizeName,
  sealRoomKey,
  unb64Exact,
  unhex,
  unStdB64,
  utf8,
  verifyMailItem,
} from "./protocol";
import type {
  DmInviteBody,
  Envelope,
  HubAnswer,
  HubTransport,
  KeyDeliveryBody,
  MailItem,
  MemberInfo,
  Sealed,
} from "./protocol";
import { ed25519Verify } from "./ed25519";
import {
  ASK_MAX_AGE_MS,
  DM_PENDING_MAX_MS,
  NOT_TAKEN_REPLY,
  OUTSTANDING_MS,
  ROOM_BODY_MAX_BYTES,
  ROOM_TOO_LARGE,
  STOP_GOOD_MS,
  STOP_WAIT_MS,
  IdMinter,
  clipText,
  packAgent,
  packHuman,
  readAgent,
  readHuman,
  roomLineText,
  textBytes,
  tooOldToStop,
  type AgentWire,
  type HumanWire,
} from "./deepmulti";
import {
  browserName,
  machineName,
  roomMatchesSuffix,
  type BrowserSession,
  type MachineInfo,
  type SessionTransport,
} from "./session";
import type { ChatIdentity } from "./identity";
import type { AccountRoom } from "./account-key";
import { RETIRED_KEYS_MAX, type RetiredStore } from "./retired";
import {
  emptyPane,
  emptyTalk,
  paneCleared,
  paneWithLine,
  stopState,
  withLine,
  withStopTaken,
  type MachineView,
  type Pane,
  type Phase,
  type Talk,
} from "./view";

/** Every pace the node keeps, in one place (ms). */
export const TIMING = {
  /** The hub's peer record lives 300 s (hub-store.ts HUB_PEER_TTL_S). */
  registerEveryMs: 120_000,
  /** A registration the hub REFUSED is not tried again at once (any refusal:
   *  a 503, a 429, no answer): so long after the first in a row, and so long
   *  from the second on — and never sooner than the hub's `Retry-After` says.
   *  An open tab must not hammer a mailbox that is down, from every browser
   *  signed in, on the bucket the computers on its network share. */
  registerBackoffFirstMs: 15_000,
  registerBackoffMs: 30_000,
  /** The app reads its account's list every sixty seconds (0.22.0; thirty
   *  seconds before): its gates know a browser this long after the site
   *  lists it. */
  sessionEveryMs: 30_000,
  /** A drain or a push that failed for another reason than the rate is tried again. */
  retryFailureMs: 30_000,
  /** The hub said 429: nothing is asked of it until this passes (or its
   *  `Retry-After`, if longer). */
  pauseAfter429Ms: 30_000,
  /** A refusal's `Retry-After` is honoured up to this, whatever it says
   *  (protocol.ts caps what it reads; the node trusts no number twice). */
  retryAfterMaxMs: RETRY_AFTER_MAX_MS,
  drainActiveMs: 8_000,
  drainIdleMs: 30_000,
  /** The person sent or picked within this long: a conversation is active. */
  recentMs: 120_000,
  joinResendMs: 5_000,
  /** Twenty-four sends — two minutes. A computer admits a browser only once
   *  its own list names it, and reads that list every 60 s: twelve sends
   *  covered one read to the second, and a computer whose read and whose
   *  mailbox round fell just so put nothing off the last Join — "refused"
   *  for a browser that was listed all along. */
  joinSendsMax: 24,
  /** After the last Join, as long as the worst case leaves for the host's
   *  answer before "refused": a computer on its slow round takes the Join up
   *  to 65 s later (its mailbox every 60 s, and a tick after that), hands
   *  its answer to the site a tick or two after that, and an idle tab reads
   *  it up to 30 s after that — about 96 s by the second review's sum, 105 s
   *  counting the hand-off. Ninety said "refused" for six seconds of a
   *  browser that was listed all along; 150 leaves room for a slower
   *  computer still (the core's own figure for a computer answering a
   *  computer is 130 s). */
  joinAnswerMs: 150_000,
  /** One push per so often, and no more than so many a minute (the hub
   *  throttles a sender to 15 a minute). */
  pushGapMs: 4_000,
  pushPerMinuteMax: 14,
  /** While a direct line waits for its conversation, the ask goes again. */
  dmAskAgainMs: 15_000,
  /** A frame this browser could not open hands its invite back at most so often. */
  inviteAgainMs: 5_000,
  /** A room frame of a newer epoch asks the host for the key again. */
  resyncGapMs: 15_000,
  /** What waits to be mailed, at the most: past it the oldest is let go. */
  outboundMax: 64,
  /** The least the page ever waits between two rounds. */
  minWaitMs: 250,
  /** "room-sealed" is a latch, not a lock-out for good: sealed rooms die with
   *  their hosts and are founded again, so the host is asked again after
   *  this (net.rs, "re-arm discovery after 5 minutes"). */
  sealedRearmMs: 300_000,
  /** The session no longer carries this browser's registration (signed in
   *  again in another tab): it is made again, at most this often. */
  registerAgainEveryMs: 60_000,
  /** The account's last good answer stands for the computers this long, and
   *  through this many failed asks at the most: past either, they are not
   *  known (a list nobody refreshes is nobody's to trust). */
  sessionStaleMs: 5 * 60_000,
  sessionFailuresMax: 3,
  /** A frame said the room is a key ahead of this browser: the key is waited
   *  for this long (two resync gaps) — none came, the room's box is closed,
   *  for a mailbox that would otherwise have this browser seal its lines
   *  under the old key for good. */
  keyWaitMs: 30_000,
} as const;

/** agent_dm.rs `REMEMBERED`: asks and line ids kept, at the most. */
const REMEMBERED = 512;
/** A computer's lines shown at the most in ten minutes (the app bounds a
 *  machine's lines the same way: human_dm.rs `LINES_PER_MACHINE`). */
const LINES_PER_MACHINE = 120;
const LINE_WINDOW_MS = 10 * 60_000;

/** What a chat identity's proof is signed over, then its installation id
 *  (agent_dm.rs `OWNERSHIP`). */
const OWNERSHIP = "DeepMulti-chat-own-v1|";

/** human_dm.rs `NOT_SENT_NO_CONVERSATION`: a person's line that never went out. */
export const NOT_SENT_NO_CONVERSATION =
  "that machine was not reached while the line waited for it — is that machine online, and in this room's chat?";
/** agent_dm.rs `NOT_SENT_NO_CONVERSATION`: an ask that never went out. */
export const ASK_NOT_SENT_NO_CONVERSATION =
  "that machine's agent was not reached while the ask was good for — is that machine online, and in this room's chat?";
/** The session's word about the room is not this browser's: nothing more is
 *  done. A password change moves an account to another room while its
 *  computers stay in the old one until one of them signs in again — the
 *  usual cause, so it is the one named. */
export const ROOM_MISMATCH = "This account's computers are still in its previous room — sign in on one of them first.";
/** The hub refused a drain's timestamp: the device's clock is off (the hub
 *  takes a minute's difference at the most). */
export const CLOCK_OFF = "This device's clock is off — the chat's mailbox refused its drain. Set the clock, then reload.";
/** The account's answer carries no registration of THIS browser (signed in
 *  again elsewhere, or the registration lapsed). */
const NO_RECORD = "the account no longer carries this browser's registration";
const NO_REGISTRATION = `${NO_RECORD} — registering again`;
/** Said on each pane for a computer that is not known because the account's
 *  answers failed — the account did not answer as it should; when it was this
 *  browser's registration it would not carry, that is said there instead. */
const NOT_ANSWERED = "the account has not answered for a while";
/** The room moved on to a key this browser does not hold, and no key came
 *  within `TIMING.keyWaitMs` of its first frame saying so: the room's box is
 *  closed, and this is said. */
export const BEHIND_KEY = "the room's key changed and the host did not answer this browser's asks for it — nothing is sent to the room until it does";

export type SendResult = { ok: true } | { ok: false; reason: string };
export type StopResult = { ok: true; count: number } | { ok: false; reason: string };

interface Outbound {
  to: string;
  env: Envelope;
  /** After this it is not sent, and `onExpire` says so. Null: no end. */
  until: number | null;
  onExpire?: () => void;
}

interface Pending {
  body: string;
  until: number;
  onExpire: () => void;
}

/** One direct conversation (rooms.rs `DmRoom`). `key` null: this browser is
 *  the higher id and has asked the computer for the conversation. */
interface Dm {
  peer: string;
  hex: string;
  key: Uint8Array | null;
  crypto: RoomCrypto | null;
  mySeq: number;
  seenSeq: number;
  pending: Pending[];
  /** When this browser last asked the computer for the conversation. */
  askedAt: number;
  /** When this browser last handed its invite back to a frame it could not open. */
  invitedAt: number;
}

/** An ask this browser made (agent_dm.rs `Made`). */
interface Made {
  call: string;
  peer: string;
  machineId: string;
  sentAt: number;
}

interface Room {
  crypto: RoomCrypto;
  members: MemberInfo[];
  mySeq: number;
  seenSeq: Map<string, number>;
}

/** What the node shows: the panes (lib/browser/view) and the node's status. */
export interface RemoteView {
  phase: Phase;
  /** The host's answer to a Join that was not a seat ("" when there is none). */
  joinAnswer: string;
  machines: MachineView[];
  /** The room chat's pane. */
  room: Pane;
  /** Each computer's two panes, by installation id. */
  talks: Map<string, Talk>;
  /** Something the person should see ("" when nothing). */
  problem: string;
  /** The account session is gone: the page goes back to the sign-in. */
  signedOut: boolean;
  /** The account names another room than this browser derived: the node
   *  stopped for good, `problem` says so, and nothing was sent. */
  cannotContinue: boolean;
  /** The session names a host this browser may be seated by. False: there is
   *  none to ask yet — a computer of the account has to open the room. */
  hostNamed: boolean;
}

export interface RemoteNodeDeps {
  now: () => number;
  identity: ChatIdentity;
  accountRoom: AccountRoom;
  /** The canonical user name: what this browser is called in the room. */
  userName: string;
  hub: HubTransport;
  session: SessionTransport;
  /** Ship a signed Leave at unload time (navigator.sendBeacon). */
  sendBeacon: (url: string, data: Blob) => boolean;
  randomBytes: (length: number) => Uint8Array;
  /** Where the digests of the room keys this browser retired outlive the page
   *  (lib/browser/retired): read once at the start, written as one is added.
   *  Absent: this page's own only. */
  retired?: RetiredStore;
  /** The view changed: draw it. */
  emit: () => void;
}

export class RemoteNode {
  private readonly view: RemoteView = {
    phase: "joining",
    joinAnswer: "",
    machines: [],
    room: emptyPane(),
    talks: new Map(),
    problem: "",
    signedOut: false,
    cannotContinue: false,
    hostNamed: false,
  };

  private stopped = false;
  private closed = false;
  /** The round under way, if any. */
  private inFlight: Promise<number> | null = null;
  private visible = true;
  private lastActedAt = Number.NEGATIVE_INFINITY;

  private session: BrowserSession | null = null;
  private sessionAt = 0;
  /** Asks of the account that failed in a row, and when it last answered with this browser's own session. */
  private sessionFailures = 0;
  private sessionGoodAt = Number.NEGATIVE_INFINITY;
  /** Past that the last good answer is not trusted for the computers. */
  private machinesUnknown = false;
  /** Why they are not known — the account's last failure, as each pane says it. */
  private unknownWhy = NOT_ANSWERED;
  private registerAgainAt = 0;
  private registered = false;
  private regAt = 0;
  /** Registrations the hub refused in a row; when the back-off before the
   *  next try ends by its own clock (0: none running); and whether that
   *  back-off had its one try by a wake already. */
  private regRefusals = 0;
  private regBackoffUntil = 0;
  private regWindowHadWake = false;
  private pausedUntil = 0;
  private outbound: Outbound[] = [];
  private pushTimes: number[] = [];
  private nextPushAt = 0;
  private drainAt = 0;
  /** The host asked — and, once seated, the host. Null until the session names one. */
  private join: { target: string; sends: number; nextAt: number; deadlineAt: number | null } | null = null;
  /** When the host said "room-sealed" (the latch's start); null: not sealed. */
  private sealedAt: number | null = null;
  private room: Room | null = null;
  /** Room keys this browser retired, by digest, at the most: a delivery of
   *  one of them is a replay, never a re-key — seated or not. What a page
   *  before this one retired is read at the start (`deps.retired`). */
  private readonly retiredKeys: string[];
  private readonly dms = new Map<string, Dm>();
  private made: Made[] = [];
  private readonly proofCache = new Map<string, boolean>();
  private readonly lineTimes = new Map<string, number[]>();
  private lineIds: string[] = [];
  private lastResyncAt = Number.NEGATIVE_INFINITY;
  /** When a frame first said the room is a key ahead of this browser (null:
   *  nothing did, or the key came since): no key within `keyWaitMs`, the
   *  room's box is closed (`lagCheck`). */
  private keyWaitSince: number | null = null;
  /** The session named no host at its last answer: the host's record lapsed
   *  (it lives 300 s), and the room may be founded again by the time a host
   *  is named once more — then this browser, if seated, asks it for the key. */
  private hostAway = false;
  private readonly askIds = new IdMinter("agentdm-");
  private readonly lineIdsMinter = new IdMinter("humandm-");
  private ownIds = 0;

  constructor(private readonly deps: RemoteNodeDeps) {
    this.retiredKeys = (deps.retired?.load() ?? []).slice(-RETIRED_KEYS_MAX);
  }

  /** The view as it stands — the same object, changed in place; `emit` says when. */
  read(): RemoteView {
    return this.view;
  }

  // ------------------------------------------------------------ life cycle

  /** The session answer the sign-in already has: the node starts from it. */
  adoptSession(session: BrowserSession): void {
    const took = this.applySession(session);
    this.sessionAt = this.now() + TIMING.sessionEveryMs;
    // Another room than this browser's: the node is done (said, and shown).
    if (!took && this.stopped) {
      this.changed();
      return;
    }
    // An answer that carries no registration of THIS browser: made again now.
    if (!this.registeredHere(session)) void this.registerAgain();
    this.changed();
  }

  /** The tab is shown again or the network is back: read and drain now —
   *  and a registration the hub refuses is tried once more (`personWoke`). */
  wake(): void {
    this.sessionAt = 0;
    this.drainAt = 0;
    this.oneRegistrationTry();
  }

  /** The person woke the node — the tab shown again, the window focused,
   *  the network back, something sent or picked: a registration the hub is
   *  refusing is tried once more at once, and no more than once inside each
   *  back-off (the back-off a wake's try opens grants none of its own: the
   *  hub is asked at most twice where it asked to be asked once). Nothing
   *  else is forced: the round it wakes reads what is due. */
  personWoke(): void {
    this.oneRegistrationTry();
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
  }

  /** The next registration try brought forward to now, for a wake by the
   *  person — only while a refusal's back-off runs, and only if this
   *  back-off has not had its try yet. */
  private oneRegistrationTry(): void {
    const now = this.now();
    if (this.regRefusals > 0 && !this.regWindowHadWake && now < this.regAt) this.regAt = now;
  }

  /** The person acted: the conversation is active from now. */
  private acted(): void {
    this.lastActedAt = this.now();
    this.oneRegistrationTry();
  }

  /** The session ends: tell the host this browser left — a beacon, for the
   *  page may be going away — then wipe every key this node holds. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.stopped = true;
    const host = this.join?.target;
    if (host) {
      const items = [leaveMailItem(this.signer(), host, this.roomHex, this.siteTime(this.now()))];
      this.deps.sendBeacon("/api/hub/inbox", new Blob([JSON.stringify({ items })], { type: "application/json" }));
    }
    this.wipeKeys();
  }

  /** One round of whatever is due at the clock's now; answers with how many
   *  ms the page may wait before the next one. A round called for while one
   *  is under way is that round: never two at once. */
  async tick(): Promise<number> {
    if (this.stopped || this.closed) return TIMING.drainIdleMs;
    if (this.inFlight) return this.inFlight;
    const round = this.round()
      .then(() => this.untilNext(this.now()))
      .finally(() => {
        this.inFlight = null;
      });
    this.inFlight = round;
    return round;
  }

  /** Ask the host again from the start (after "refused"). */
  retryJoin(): void {
    const host = this.vouchedHost();
    if (!host || this.room) return;
    this.acted();
    this.beginJoin(host.peerId);
    this.changed();
  }

  // ------------------------------------------------------------- the person

  /** The person picked a computer: its two panes exist from that moment
   *  (empty, until a line is there), and its direct conversation opens. */
  pick(installationId: string | null): void {
    const machine = installationId === null ? null : this.machine(installationId);
    if (!machine) return;
    this.acted();
    this.putTalk(machine.installationId, this.talkOf(machine.installationId));
    const peer = machine.chatPeerId;
    if (peer) {
      const dm = this.startDm(peer);
      if (dm.crypto) this.sendInvite(dm);
    }
  }

  /** A line to the room — plain text (the browser sends nothing else). */
  sendRoomText(text: string): SendResult {
    const body = text.trim();
    if (!body) return { ok: false, reason: "nothing to send" };
    if (textBytes(body) > ROOM_BODY_MAX_BYTES) return { ok: false, reason: ROOM_TOO_LARGE };
    const room = this.room;
    if (!room) return { ok: false, reason: "the chat is connecting — messages can be sent once it is ready" };
    // Seated, but behind the room's key: a line now would be sealed under the old one.
    if (this.view.phase === "behind") return { ok: false, reason: BEHIND_KEY };
    const now = this.now();
    this.acted();
    room.mySeq++;
    const env: Envelope = { Chat: { frame: room.crypto.seal(this.me, room.mySeq, KIND.chat, utf8(body)) } };
    const until = now + DM_PENDING_MAX_MS;
    for (const member of room.members) {
      if (member.peer !== this.me) this.queue({ to: member.peer, env, until });
    }
    const id = `own-${++this.ownIds}`;
    this.view.room = paneWithLine(this.view.room, { id, ts: now, side: "you", name: "", body });
    this.changed();
    return { ok: true };
  }

  /** A person's line to the person at a computer (the private chat). */
  sendPrivateText(installationId: string, text: string): SendResult {
    const machine = this.machine(installationId);
    if (!machine) return { ok: false, reason: "That computer is not in this account's list." };
    const usable = this.usable(machine);
    if (!usable.ok) return usable;
    const body = clipText(text.trim());
    if (!body) return { ok: false, reason: "nothing to send" };
    const now = this.now();
    this.acted();
    const id = this.lineIdsMinter.next(now);
    this.putTalk(installationId, withLine(this.talkOf(installationId), "private", { id, ts: now, side: "you", name: "", body }));
    this.deliver(
      machine,
      packHuman({ id, text: body }),
      now + DM_PENDING_MAX_MS,
      () => this.lineNotSent(installationId, "private", `unsent-${id}`, NOT_SENT_NO_CONVERSATION),
    );
    return { ok: true };
  }

  /** An instruction for the agent of a computer (the "Arzak on ‹name›"
   *  pane), good for as long as an ask ever is — a person's box does not say
   *  how long they will wait (agent_dm.rs `ask_person`). */
  askAgent(installationId: string, text: string): SendResult {
    const machine = this.machine(installationId);
    if (!machine) return { ok: false, reason: "That computer is not in this account's list." };
    const usable = this.usable(machine);
    if (!usable.ok) return usable;
    const peer = machine.chatPeerId;
    if (peer === null) return { ok: false, reason: "That computer has not joined this room's chat yet — try again in a minute." };
    const body = clipText(text.trim());
    if (!body) return { ok: false, reason: "nothing to send" };
    const now = this.now();
    this.acted();
    const call = this.askIds.next(now);
    this.remember({ call, peer, machineId: installationId, sentAt: now });
    this.putTalk(installationId, withLine(this.talkOf(installationId), "agent", { id: call, ts: now, side: "you", name: "", body }));
    this.deliver(
      machine,
      packAgent({ role: "ask", call, text: body, ts_ms: now, by: "person", good_ms: ASK_MAX_AGE_MS, for_call: null }),
      now + ASK_MAX_AGE_MS,
      () => {
        this.forgetMade(call);
        this.lineNotSent(installationId, "agent", `unsent-${call}`, ASK_NOT_SENT_NO_CONVERSATION);
        this.syncAsks(installationId);
      },
    );
    this.syncAsks(installationId);
    return { ok: true };
  }

  /** Stop the tasks this browser's asks started at a computer: one stop for
   *  every ask of that computer still outstanding there (agent_dm.rs
   *  `stop_tasks_of`). A build from before stops name asks, so to it a stop
   *  would go out and nothing would stop: refused in the app's own words
   *  (`too_old_to_stop`). With no ask outstanding, nothing is sent and the
   *  person is told. */
  stopAsks(installationId: string): StopResult {
    const machine = this.machine(installationId);
    if (!machine) return { ok: false, reason: "That computer is not in this account's list." };
    const usable = this.usable(machine);
    if (!usable.ok) return usable;
    const tooOld = tooOldToStop(machineName(machine), machine.appVersion);
    if (tooOld) return { ok: false, reason: tooOld };
    const now = this.now();
    const asks = this.made.filter((m) => m.machineId === installationId && now - m.sentAt <= OUTSTANDING_MS);
    if (asks.length === 0) return { ok: false, reason: `${machineName(machine)} is not running a task of yours` };
    this.acted();
    for (const ask of asks) {
      // A stop's own call id is its own: a stop answers no ask, so nothing is
      // ever matched to it.
      const call = this.askIds.next(now);
      this.deliver(
        machine,
        packAgent({ role: "stop", call, text: "", ts_ms: now, by: "person", good_ms: STOP_GOOD_MS, for_call: ask.call }),
        now + STOP_WAIT_MS,
        () => undefined, // not an ask: nothing is closed when a stop never goes out
      );
    }
    this.putTalk(installationId, withStopTaken(this.talkOf(installationId), now));
    return { ok: true, count: asks.length };
  }

  /** Clear a pane's view — the view alone: a line that arrives afterwards shows. */
  clear(pane: "room" | "private" | "agent", installationId?: string): void {
    if (pane === "room") {
      this.view.room = paneCleared(this.view.room);
    } else if (installationId !== undefined && this.view.talks.has(installationId)) {
      const talk = this.talkOf(installationId);
      this.putTalk(installationId, pane === "private" ? { ...talk, private: paneCleared(talk.private) } : { ...talk, agent: paneCleared(talk.agent) });
    }
    this.changed();
  }

  // --------------------------------------------------------------- inside

  private get me(): string {
    return this.deps.identity.peerId;
  }

  private get gk(): Uint8Array {
    return this.deps.accountRoom.effectiveGk;
  }

  private get roomHex(): string {
    return this.deps.accountRoom.roomHex;
  }

  private signer() {
    const { identity } = this.deps;
    return { peerId: identity.peerId, publicKeyB64: identity.publicKeyB64, sign: identity.sign };
  }

  private now(): number {
    return Math.floor(this.deps.now());
  }

  /** The time a mailed item is stamped with: the site's own once the hub
   *  said it (the hub judges an item's time by ITS clock, ±25 h) — else this
   *  device's. */
  private siteTime(fallback: number): number {
    return this.deps.hub.siteTime?.() ?? fallback;
  }

  /** What this browser is called in the room (session.ts `browserName`). */
  private get roomName(): string {
    return browserName(this.deps.userName);
  }

  private changed(): void {
    this.deps.emit();
  }

  private wipeKeys(): void {
    if (this.room) this.room.crypto.key.fill(0);
    for (const dm of this.dms.values()) dm.key?.fill(0);
    this.gk.fill(0);
  }

  // ------------------------------------------------------------- the session

  private machine(installationId: string): MachineInfo | null {
    return this.session?.machines.find((m) => m.installationId === installationId) ?? null;
  }

  /** May this browser send to that computer now: a pane is usable only
   *  while its computer is online, and only a computer that proves a chat
   *  identity in the session's list can be talked to at all — and not once
   *  the account has stopped saying (its last answer is past its bound). */
  private usable(machine: MachineInfo | null): SendResult {
    if (!machine) return { ok: false, reason: "That computer is not in this account's list." };
    const name = machineName(machine);
    if (this.machinesUnknown) return { ok: false, reason: `${name} is not known — ${this.unknownWhy}.` };
    if (!machine.online) return { ok: false, reason: `${name} is offline.` };
    if (machine.chatPeerId === null || !this.listedMachine(machine.chatPeerId)) {
      return { ok: false, reason: `${name} has not joined this room's chat yet — try again in a minute.` };
    }
    return { ok: true };
  }

  /** The computer a chat identity belongs to — only if the session lists it
   *  with a proof that identity's own key made (agent_dm.rs `owns`, by the
   *  key the peer id names: identity.rs `proves`); null for anyone else,
   *  whoever signs for them — and for everyone while the list is not known
   *  (its last answer past its bound): the panes' boxes are closed then, and
   *  what the node admits closes with them. */
  private listedMachine(peerId: string): MachineInfo | null {
    if (this.machinesUnknown) return null;
    const m = this.session?.machines.find((x) => x.chatPeerId === peerId);
    if (!m) return null;
    const proof = m.chatPeerProof;
    if (proof === null) return null;
    const cacheKey = `${peerId}|${proof}|${m.installationId}`;
    let ok = this.proofCache.get(cacheKey);
    if (ok === undefined) {
      const signature = unStdB64(proof);
      const publicKey = publicKeyFromPeerId(peerId);
      ok = signature !== null && publicKey !== null && ed25519Verify(signature, utf8(`${OWNERSHIP}${m.installationId}`), publicKey);
      this.proofCache.set(cacheKey, ok);
      if (this.proofCache.size > 256) forgetFirst(this.proofCache);
    }
    return ok ? m : null;
  }

  /** May the session's room host seat this browser: a listed computer with a
   *  proving identity, whose key — as the session gives it, the libp2p
   *  protobuf (36 bytes) the hub's room record carries (hub.rs
   *  `register_room`) — derives that id. */
  private hostAllowed(host: { peerId: string; publicKeyB64: string }): boolean {
    if (!this.listedMachine(host.peerId)) return false;
    const protobuf = unb64Exact(host.publicKeyB64, 36);
    if (!protobuf) return false;
    try {
      return peerIdFromPublic(ed25519RawFromProtobuf(protobuf)) === host.peerId;
    } catch {
      return false; // the 36 bytes are not the Ed25519 protobuf shape
    }
  }

  /** The host the session vouches for — a listed computer whose chat
   *  identity proves itself and whose key derives its id — or null: then no
   *  one is a host to this browser. */
  private vouchedHost(): { peerId: string; publicKeyB64: string } | null {
    const host = this.session?.roomHost;
    return host && this.hostAllowed(host) ? host : null;
  }

  private machineViews(): MachineView[] {
    return (this.session?.machines ?? []).map((m) => {
      const usable = this.usable(m);
      return {
        installationId: m.installationId,
        name: machineName(m),
        online: m.online,
        reachable: usable.ok,
        reason: usable.ok ? "" : usable.reason,
      };
    });
  }

  /** Whether the session carries THIS browser's registration (the register
   *  route puts it there; a session signed in again elsewhere has none). */
  private registeredHere(session: BrowserSession): boolean {
    return session.browser !== null && session.browser.peerId === this.me;
  }

  private async refreshSession(): Promise<void> {
    this.sessionAt = this.now() + TIMING.sessionEveryMs;
    const answer = await this.deps.session.fetch();
    if (answer.status === 401) {
      // The account session is gone: nothing more is done until a sign-in.
      this.signedOut();
      return;
    }
    if (answer.status !== 200 || answer.session === null) {
      this.accountFailed(answer.status === 0 ? "the account did not answer" : `the account answered ${answer.status}`, NOT_ANSWERED);
      return;
    }
    if (!this.applySession(answer.session)) {
      // Another room: the node is done, and nothing more is asked. No
      // registration of this browser (said by `applySession`): such an answer
      // names no computer of this browser's room, so the registration is made
      // again and the session read behind it — the round counts as ONE failed
      // ask of the account, however that went.
      if (this.stopped) return;
      if ((await this.registerAgain()) === "later") this.accountFailed(NO_REGISTRATION, NO_RECORD);
      this.changed();
      return;
    }
    // The account answered: a problem that was its own is over (a later
    // failure in this round says itself again).
    this.problemOver("the account");
    this.changed();
  }

  /** The account did not answer as it should: said (`problem`), and said on
   *  each pane as the cause (`why`) once the computers this browser still
   *  holds are not known past a bound — three failed asks in a row, or five
   *  minutes: the account did not answer, or it would not carry this
   *  browser's registration again. */
  private accountFailed(problem: string, why: string): void {
    this.sessionFailures++;
    this.view.problem = problem;
    this.unknownWhy = why;
    if (this.sessionFailures >= TIMING.sessionFailuresMax || this.now() - this.sessionGoodAt > TIMING.sessionStaleMs) {
      if (!this.machinesUnknown) {
        this.machinesUnknown = true;
        this.view.machines = this.machineViews();
      }
    }
    this.changed();
  }

  /** The account's answer was this browser's own session: its computers are
   *  known again from now. */
  private accountGood(): void {
    this.sessionFailures = 0;
    this.sessionGoodAt = this.now();
    this.machinesUnknown = false;
  }

  /** Register this browser on the account session again — at most once a
   *  minute — and read the session behind it. "later": a minute has not
   *  passed since the last try, so nothing was asked, said or counted;
   *  "done": registered, and the session behind it taken; "failed": said, and
   *  counted against the list's bound like any failed ask. */
  private async registerAgain(): Promise<"done" | "failed" | "later"> {
    const now = this.now();
    if (now < this.registerAgainAt) return "later";
    this.registerAgainAt = now + TIMING.registerAgainEveryMs;
    const status = await this.deps.session.register();
    if (this.done) return "failed";
    if (status === 401) {
      this.signedOut();
      return "failed";
    }
    if (status !== 200) {
      this.accountFailed(registerAgainProblem(status), registerAgainWhy(status));
      return "failed";
    }
    const again = await this.deps.session.fetch();
    if (this.done) return "failed";
    if (again.status === 401) {
      this.signedOut();
      return "failed";
    }
    if (again.status !== 200 || again.session === null) {
      this.accountFailed(again.status === 0 ? "the account did not answer after the registration" : `the account answered ${again.status}`, NOT_ANSWERED);
      return "failed";
    }
    if (this.applySession(again.session)) this.problemOver("the account");
    else {
      // Another room than this browser's: the node halted just there, and the
      // sentence it set is the card's — not the registration's missing record.
      if (this.done) return "failed";
      this.accountFailed(NO_REGISTRATION, NO_RECORD); // registered — and its answer still carries no record of it
    }
    this.changed();
    return "done";
  }

  /** The account session is gone: the page goes back to the sign-in. */
  private signedOut(): void {
    this.view.signedOut = true;
    this.stopped = true;
    this.changed();
  }

  /** What went wrong with `whose` answer is over now: its sentence goes. */
  private problemOver(whose: string): void {
    if (this.view.problem.startsWith(whose)) this.view.problem = "";
  }

  /** Take the account's answer. False — and nothing taken — when it names
   *  another room than this browser's (the node is then done for good), or
   *  when it carries no registration of THIS browser: such an answer names no
   *  computer of the room this browser registered for, so what is held stands
   *  and it is said. */
  private applySession(session: BrowserSession): boolean {
    // The session's word about the room is a cross-check, made before any
    // of it is used: this browser's own room must end with the eight
    // characters the account names. It never is, and the node is done.
    if (!roomMatchesSuffix(this.roomHex, session.roomSuffix)) {
      this.haltForRoom();
      return false;
    }
    if (this.session !== null && !this.registeredHere(session)) {
      // Said here; COUNTED by the round that follows (a registration tried
      // and refused, or one not yet due) — never twice for one answer.
      this.view.problem = NO_REGISTRATION;
      return false;
    }
    this.accountGood();
    this.session = session;
    this.view.machines = this.machineViews();
    // A computer the list no longer vouches for is not talked to: its
    // conversation is forgotten, and what waited there was not sent.
    for (const [hex, dm] of [...this.dms]) {
      if (this.listedMachine(dm.peer)) continue;
      dm.key?.fill(0);
      for (const p of dm.pending) p.onExpire();
      dm.pending = [];
      this.dms.delete(hex);
    }
    // A host this browser may be seated by is asked, from the start, whenever
    // it is not the one already asked; a host asked that the session no
    //  longer vouches for is not asked again.
    const host = this.vouchedHost();
    this.view.hostNamed = host !== null;
    if (host && this.join?.target !== host.peerId) this.beginJoin(host.peerId);
    else if (!host && this.join && !this.room) this.join = null;
    // Seated, and the answer before named no host — the host's record lapsed
    // (it lives 300 s), and the room may have been founded again meanwhile. A
    // host named once more is asked for the key, the seat kept: its answer
    // says — the key held, nothing changes; another key, that one, at
    // whatever epoch. Suspicion alone closes no box: nothing here says a key
    // is ahead.
    if (host && this.hostAway && this.room && this.join) this.resync();
    this.hostAway = host === null;
    return true;
  }

  /** The account named another room: nothing of that session is taken, what
   *  was held is dropped and wiped, nothing more is asked or sent — and what
   *  waited to be mailed is closed where it was typed. */
  private haltForRoom(): void {
    this.stopped = true;
    this.session = null;
    this.join = null;
    for (const dm of this.dms.values()) {
      for (const p of dm.pending) p.onExpire();
      dm.pending = [];
    }
    this.dms.clear();
    for (const entry of this.outbound) entry.onExpire?.();
    this.outbound = [];
    this.wipeKeys();
    this.room = null;
    this.view.machines = [];
    this.view.phase = "joining";
    this.view.cannotContinue = true;
    this.view.problem = ROOM_MISMATCH;
  }

  /** Ask `host` from the start. A seat this browser had is let go with its
   *  key RETIRED (`dropSeat`): the room it opened is another's to seat in now. */
  private beginJoin(host: string): void {
    this.dropSeat();
    this.join = { target: host, sends: 0, nextAt: this.now(), deadlineAt: null };
    this.view.phase = "joining";
    this.view.joinAnswer = "";
    this.sealedAt = null;
  }

  /** The seat is gone (the host left): the key is dropped — retired with the
   *  seat (`dropSeat`) — and the session's next answer says whom to ask. */
  private unseat(answer: string): void {
    this.dropSeat();
    this.join = null;
    this.view.phase = "joining";
    this.view.joinAnswer = answer;
  }

  /** Let the seat's key go: retired, then wiped. Only wiped, the mailbox
   *  could hand a delivery of it over again, and it would be taken for
   *  "another key" once the room was founded again — at the epoch it names,
   *  the higher one if the room was rotated before the seat ended. The room's
   *  frames would then not be newer, so nothing would ask for the key again:
   *  the browser would sit apart for good. */
  private dropSeat(): void {
    if (!this.room) return;
    this.retire(this.room.crypto.key);
    this.room.crypto.key.fill(0);
    this.room = null;
    this.keyWaitSince = null; // another seat's wait is not this one's
  }

  // ---------------------------------------------------------------- rounds

  /** One round. Between its steps the node may be done — closed, signed
   *  out, or halted for another room — and then nothing more is asked or
   *  sent: every key it held is wiped by then. Nothing is mailed or drained
   *  before a registration stands: a mailbox refusing it is asked of at its
   *  back-off's pace and no faster. */
  private async round(): Promise<void> {
    let now = this.now();
    if (now >= this.sessionAt) await this.refreshSession();
    if (this.done) return;
    now = this.now();
    this.lagCheck(now);
    if (now < this.pausedUntil) return;
    if (now >= this.regAt) await this.register();
    if (this.done) return;
    now = this.now();
    if (now < this.pausedUntil || !this.registered) return;
    this.joinStep(now);
    await this.flush(now);
    if (this.done) return;
    now = this.now();
    if (now < this.pausedUntil) return;
    if (now >= this.drainAt) await this.drain();
    if (this.done) return;
    now = this.now();
    if (now < this.pausedUntil) return;
    await this.flush(now); // the answers the drain called for
    this.expire(now);
  }

  /** Closed, signed out, or halted: nothing more is asked or sent. */
  private get done(): boolean {
    return this.stopped || this.closed;
  }

  /** The hub said 429 — it is counting this address's calls: nothing is
   *  asked of it for its pause, or for as long as it asked. */
  private pause(now: number, retryAfterMs: number = 0): void {
    this.pausedUntil = now + Math.max(TIMING.pauseAfter429Ms, retryAfterMs);
  }

  /** How long a refusal asked to be left for: its `Retry-After`, at the most
   *  `TIMING.retryAfterMaxMs` — whatever a proxy put in the header, or a
   *  transport read of it. */
  private retryAfter(answer: HubAnswer): number {
    return Math.max(0, Math.min(answer.retryAfterMs ?? 0, TIMING.retryAfterMaxMs));
  }

  /** Register at the hub, when due. A refusal — any answer but 200: a 503, a
   *  429, no answer at all — is not tried again at once: 15 s after the first
   *  in a row, 30 s from the second on, and never sooner than the hub's
   *  `Retry-After` says (one try more at once for a wake by the person,
   *  `oneRegistrationTry`). Its sentence stays up until a registration is
   *  taken: a drain the mailbox happens to answer meanwhile does not explain
   *  a registration it is still refusing. */
  private async register(): Promise<void> {
    const { identity } = this.deps;
    const answer = await this.deps.hub.reg(identity.peerId, identity.publicKeyB64, identity.sign);
    const at = this.now();
    if (answer.status === 200) {
      this.registered = true;
      this.regAt = at + TIMING.registerEveryMs;
      this.regRefusals = 0;
      this.regBackoffUntil = 0;
      this.problemOver("the chat's mailbox");
      this.changed();
      return;
    }
    // Tried before the back-off ran out: the try was a wake's.
    const byWake = at < this.regBackoffUntil;
    this.regRefusals++;
    const backoff = this.regRefusals === 1 ? TIMING.registerBackoffFirstMs : TIMING.registerBackoffMs;
    this.regBackoffUntil = at + Math.max(backoff, this.retryAfter(answer));
    this.regAt = this.regBackoffUntil;
    this.regWindowHadWake = byWake;
    if (answer.status === 429) this.pause(at, this.retryAfter(answer));
    // Said — or the page would say "connecting…" for good.
    this.view.problem = hubRefused(answer.status, "registration");
    this.changed();
  }

  /** The Join of the moment, when it is due: every 5 s, twenty-four times at
   *  the most; after the last, the host keeps an answer's time to seat. A host
   *  that answered "room-sealed" is not asked again — for five minutes:
   *  sealed rooms die with their hosts and are founded again, and the
   *  asking starts over from the start (net.rs). */
  private joinStep(now: number): void {
    if (this.view.phase === "sealed") {
      if (this.sealedAt === null || now - this.sealedAt < TIMING.sealedRearmMs) return;
      this.view.phase = "joining";
      this.view.joinAnswer = "";
      this.sealedAt = null;
      if (this.join) {
        this.join.sends = 0;
        this.join.nextAt = now;
        this.join.deadlineAt = null;
      }
      this.changed();
    }
    const join = this.join;
    if (!join || this.room) return;
    if (join.sends >= TIMING.joinSendsMax) {
      if (join.deadlineAt !== null && now >= join.deadlineAt && this.view.phase === "joining") {
        this.view.phase = "refused";
        this.changed();
      }
      return;
    }
    if (now < join.nextAt) return;
    const raw = unb64Exact(this.deps.identity.publicKeyRawB64, 32);
    if (!raw) return;
    const { identity } = this.deps;
    this.queue({ to: join.target, env: buildJoin(this.roomHex, this.me, this.roomName, this.gk, raw, identity.sign), until: null });
    join.sends++;
    join.nextAt = now + TIMING.joinResendMs;
    if (join.sends >= TIMING.joinSendsMax) join.deadlineAt = now + TIMING.joinAnswerMs;
  }

  private nextPushAllowed(): number {
    const first = this.pushTimes[0];
    if (this.pushTimes.length >= TIMING.pushPerMinuteMax && first !== undefined) return first + 60_000;
    return this.nextPushAt;
  }

  /** One push of what is queued (at most 16 items), when the sender's pace
   *  allows: a 429 puts it back and pauses; another failure puts it back for
   *  30 s — never less than the hub's `Retry-After` — and says so. */
  private async flush(now: number): Promise<void> {
    this.pushTimes = this.pushTimes.filter((t) => now - t < 60_000);
    if (this.outbound.length === 0 || now < this.nextPushAllowed()) return;
    const batch = this.outbound.splice(0, HUB_INBOX_BATCH_MAX);
    const { identity } = this.deps;
    const signer = { peerId: identity.peerId, publicKeyB64: identity.publicKeyB64, sign: identity.sign };
    const items = batch.map(({ to, env }) => mailItem(signer, to, env, this.siteTime(now)));
    const answer = await this.deps.hub.mailPush(identity.peerId, identity.publicKeyB64, identity.sign, items);
    const at = this.now();
    if (answer.status === 200) {
      this.pushTimes.push(at);
      this.nextPushAt = at + TIMING.pushGapMs;
      this.mailboxAnswered();
    } else if (answer.status === 429) {
      this.outbound.unshift(...batch);
      this.pause(at, this.retryAfter(answer));
    } else {
      this.outbound.unshift(...batch);
      this.nextPushAt = at + Math.max(TIMING.retryFailureMs, this.retryAfter(answer));
      this.view.problem = answer.status === 0 ? "the chat's mailbox did not answer" : `the chat's mailbox answered ${answer.status}`;
    }
    this.changed();
  }

  /** A drain, when due. Refused, it is not asked again for 30 s — never less
   *  than the hub's `Retry-After`; a 429 holds everything for the pause. */
  private async drain(): Promise<void> {
    const { identity } = this.deps;
    const answer = await this.deps.hub.mailDrain(identity.peerId, identity.sign);
    const now = this.now();
    if (answer.status === 200) {
      this.drainAt = now + this.drainEvery();
      this.mailboxAnswered();
      // A drain went through: the clock is not what stood in its way.
      if (this.view.problem === CLOCK_OFF) this.view.problem = "";
      for (const item of answer.items.slice(0, MAIL_ITEMS_MAX)) this.takeItem(item);
    } else if (answer.status === 429) {
      this.pause(now, this.retryAfter(answer));
      this.drainAt = now;
    } else if (answer.status === 403) {
      // No registration behind this peer id any more: register again first
      // (at once, unless a refusal's back-off is running: that stands).
      this.registered = false;
      if (this.regRefusals === 0) this.regAt = 0;
      this.drainAt = now + TIMING.retryFailureMs;
    } else {
      this.drainAt = now + Math.max(TIMING.retryFailureMs, this.retryAfter(answer));
      // The hub takes a drain's timestamp within a minute of its own. Refused
      // that way with the site's time already applied (protocol.ts SiteClock),
      // it is this device's clock that is off — said so, not as "answered 400".
      this.view.problem = answer.clockOff ? CLOCK_OFF : answer.status === 0 ? "the chat's mailbox did not answer" : `the chat's mailbox answered ${answer.status}`;
      this.changed();
    }
  }

  /** The mailbox answered a push or a drain: what was ITS OWN problem is
   *  over — unless it is still refusing the registration: that sentence
   *  stays until a registration is taken. */
  private mailboxAnswered(): void {
    if (this.regRefusals === 0) this.problemOver("the chat's mailbox");
  }

  /** A conversation is active: the person acted just now, or something
   *  waits — a seat, a direct conversation, an answer, a stop. */
  private isActive(): boolean {
    if (!this.visible) return false;
    const now = this.now();
    if (now - this.lastActedAt < TIMING.recentMs) return true;
    if (!this.room && this.join) return true;
    if (this.made.some((m) => now - m.sentAt <= OUTSTANDING_MS)) return true;
    for (const dm of this.dms.values()) if (dm.pending.length > 0) return true;
    for (const talk of this.view.talks.values()) if (stopState(talk, now) === "stopping") return true;
    return false;
  }

  private drainEvery(): number {
    return this.isActive() ? TIMING.drainActiveMs : TIMING.drainIdleMs;
  }

  /** How long until the earliest of everything the next round can do is due.
   *  Nothing is mailed or drained before a registration stands, so their
   *  times are not waited for meanwhile: a mailbox refusing the registration
   *  is left alone for the whole back-off, not ticked at. */
  private untilNext(now: number): number {
    let wait = Number.POSITIVE_INFINITY;
    const consider = (at: number): void => {
      wait = Math.min(wait, Math.max(0, at - now));
    };
    if (this.pausedUntil > now) consider(this.pausedUntil);
    consider(this.sessionAt);
    consider(this.regAt);
    // The room a key ahead: the box is closed when the wait for the key runs out.
    if (this.keyWaitSince !== null) consider(this.keyWaitSince + TIMING.keyWaitMs);
    if (this.registered) {
      const join = this.join;
      if (join && !this.room) {
        if (join.sends < TIMING.joinSendsMax) consider(join.nextAt);
        else if (join.deadlineAt !== null && this.view.phase === "joining") consider(join.deadlineAt);
      }
      if (this.view.phase === "sealed" && this.sealedAt !== null) consider(this.sealedAt + TIMING.sealedRearmMs);
      if (this.outbound.length > 0) consider(this.nextPushAllowed());
      for (const dm of this.dms.values()) {
        for (const p of dm.pending) consider(p.until);
        if (!dm.key && dm.pending.length > 0) consider(dm.askedAt + TIMING.dmAskAgainMs);
      }
      for (const entry of this.outbound) if (entry.until !== null) consider(entry.until);
      consider(this.drainAt);
    }
    if (!Number.isFinite(wait)) wait = TIMING.drainIdleMs;
    return Math.max(wait, TIMING.minWaitMs);
  }

  // ------------------------------------------------------------- outbound

  private queue(entry: Outbound): void {
    this.outbound.push(entry);
    while (this.outbound.length > TIMING.outboundMax) {
      const dropped = this.outbound.shift();
      if (dropped) dropped.onExpire?.();
    }
  }

  /** What waited too long — for a conversation, or to be mailed — never goes
   *  out that late: closed where it was typed. And a conversation still not
   *  open is asked for again. */
  private expire(now: number): void {
    for (const dm of this.dms.values()) {
      const gone = dm.pending.filter((p) => p.until <= now);
      if (gone.length > 0) {
        dm.pending = dm.pending.filter((p) => p.until > now);
        for (const p of gone) p.onExpire();
      }
      if (!dm.key && dm.pending.length > 0) this.askForConversation(dm);
    }
    const late = this.outbound.filter((e) => e.until !== null && e.until <= now);
    if (late.length > 0) {
      this.outbound = this.outbound.filter((e) => e.until === null || e.until > now);
      for (const e of late) e.onExpire?.();
    }
    // An ask stops being outstanding with time too: each pane's count is read again.
    for (const id of [...this.view.talks.keys()]) this.syncAsks(id);
  }

  private dmHex(peer: string): string {
    return dmRoomHex(this.gk, this.me, peer);
  }

  private newDm(peer: string): Dm {
    const far = Number.NEGATIVE_INFINITY;
    return { peer, hex: this.dmHex(peer), key: null, crypto: null, mySeq: this.now(), seenSeq: 0, pending: [], askedAt: far, invitedAt: far };
  }

  /** rooms.rs `open_dm` for this side: a fresh key, and the conversation under it. */
  private mint(dm: Dm): void {
    const roomId = unhex(dm.hex);
    if (!roomId) return;
    const key = this.deps.randomBytes(32);
    dm.key = key;
    dm.crypto = new RoomCrypto(roomId, 1, key);
  }

  /** rooms.rs `start_dm`: only the LOWER peer id mints the conversation's
   *  key. A browser whose id is the higher asks the computer for the
   *  conversation instead, and nothing is ready here until that invite
   *  arrives — so a frame is never sent under a key the other side does not
   *  hold. */
  private startDm(peer: string): Dm {
    const hex = this.dmHex(peer);
    const held = this.dms.get(hex);
    if (held) return held;
    const dm = this.newDm(peer);
    this.dms.set(hex, dm);
    if (peer < this.me) this.askForConversation(dm);
    else this.mint(dm);
    return dm;
  }

  /** `Error { "unknown-room:<hex>" }` to the computer: the core's way to ask
   *  the lower id for the conversation. */
  private askForConversation(dm: Dm): void {
    const now = this.now();
    if (now - dm.askedAt < TIMING.dmAskAgainMs) return;
    dm.askedAt = now;
    this.queue({ to: dm.peer, env: { Error: { message: `unknown-room:${dm.hex}` } }, until: null });
  }

  /** The invite, the conversation's key sealed under the account's key for
   *  the computer alone (rooms.rs `open_dm`; a direct conversation pins
   *  epoch 1). */
  private sendInvite(dm: Dm): void {
    if (!dm.key || !dm.crypto) return;
    const ct = sealRoomKey(this.gk, dm.crypto.roomId, 1, dm.peer, dm.key);
    this.queue({ to: dm.peer, env: { DmInvite: { room_id_hex: dm.hex, key_ct_b64: b64(ct) } }, until: null });
  }

  /** A direct frame on its way, the invite before it — every time
   *  (human_chat.rs `dm_out`: it is idempotent, and a computer that restarted
   *  then holds the key before the frame arrives). */
  private sendFrame(dm: Dm, body: string, until: number, onExpire: () => void): void {
    if (!dm.crypto) return;
    dm.mySeq++;
    const frame = dm.crypto.seal(this.me, dm.mySeq, KIND.chat, utf8(body));
    this.sendInvite(dm);
    this.queue({ to: dm.peer, env: { Chat: { frame } }, until, onExpire });
  }

  private deliver(machine: MachineInfo, body: string, until: number, onExpire: () => void): void {
    const peer = machine.chatPeerId;
    if (!peer) return;
    const dm = this.startDm(peer);
    if (dm.crypto) {
      this.sendFrame(dm, body, until, onExpire);
      return;
    }
    dm.pending.push({ body, until, onExpire }); // the conversation is not open here yet
  }

  /** The conversation just opened: what waited for it goes out. */
  private flushPending(dm: Dm): void {
    const waiting = dm.pending;
    dm.pending = [];
    for (const p of waiting) this.sendFrame(dm, p.body, p.until, p.onExpire);
  }

  /** Ask the host for the room's key again (the portal's `resync`), not more
   *  often than the gap. */
  private resync(): void {
    const join = this.join;
    if (!join) return;
    const now = this.now();
    if (now - this.lastResyncAt < TIMING.resyncGapMs) return;
    this.lastResyncAt = now;
    const raw = unb64Exact(this.deps.identity.publicKeyRawB64, 32);
    if (!raw) return;
    const { identity } = this.deps;
    this.queue({ to: join.target, env: buildJoin(this.roomHex, this.me, this.roomName, this.gk, raw, identity.sign), until: null });
  }

  /** The room is a key ahead of this browser — a frame of a newer epoch, or
   *  the host's own frame under another key: the key is waited for from now
   *  (`keyWaitMs`, then the box is closed), and asked for. The asking goes on
   *  at the resync's pace while frames say so: it is the way out. */
  private keyAhead(): void {
    if (this.keyWaitSince === null) this.keyWaitSince = this.now();
    this.resync();
  }

  /** A frame of a newer epoch than this browser holds, from `from`. It is
   *  the ROOM's word from the host this browser asked, or from a computer the
   *  session lists — the room is a key ahead then. Anyone at all can mail a
   *  frame with a newer epoch in it: from anyone else it asks the host, and
   *  waits for nothing, so that a stranger's frame closes no box. */
  private newerEpoch(from: string): void {
    if (from === this.join?.target || this.listedMachine(from) !== null) this.keyAhead();
    else this.resync();
  }

  /** A key the host delivered was taken — or the host's word says the key
   *  held is the room's, or a rotation the host sealed applied: the wait for
   *  it is over, and a box closed for its absence is open again. */
  private keyTaken(): void {
    this.keyWaitSince = null;
    if (this.view.phase === "behind") {
      this.view.phase = "seated";
      this.changed();
    }
  }

  /** No key within `keyWaitMs` of the room's being a key ahead: the box is
   *  closed, and said so (`BEHIND_KEY`) — by time, whether or not another
   *  frame came to ask over. */
  private lagCheck(now: number): void {
    if (this.keyWaitSince !== null && now - this.keyWaitSince >= TIMING.keyWaitMs && this.view.phase !== "behind") {
      this.view.phase = "behind";
      this.changed();
    }
  }

  // -------------------------------------------------------------- inbound

  /** One drained item (already read in the hub's shape): nothing of it is
   *  looked at before it is whole, for this browser, and signed by the key
   *  that derives its sender (net.rs `drain_mailbox`, hub.rs
   *  `verify_mail_item`). */
  private takeItem(item: MailItem): void {
    const json = item.env_json;
    if (typeof json !== "string" || typeof item.to !== "string") return;
    if (item.to !== this.me) return;
    // Bounded in bytes, as the Rust counts it (net.rs `env_json.len()`).
    if (json.length > MAIL_ITEM_MAX_JSON || textBytes(json) > MAIL_ITEM_MAX_JSON) return;
    let from: string;
    try {
      from = verifyMailItem(item);
    } catch {
      return; // not signed by the key that derives its sender: nobody's
    }
    if (from === this.me) return;
    const env = parseEnvelope(safeParse(item.env_json));
    if (!env) return;
    this.handle(from, env);
  }

  private handle(from: string, env: Envelope): void {
    // (`in` narrows the union to its variant; a switch on the key's name would not.)
    if ("KeyDelivery" in env) this.onKeyDelivery(from, env.KeyDelivery);
    else if ("Members" in env) this.onMembers(from, env.Members.frame);
    else if ("Chat" in env) {
      if (env.Chat.frame.room_id_hex === this.roomHex) this.onRoomFrame(from, env.Chat.frame);
      else this.onDmFrame(from, env.Chat.frame);
    } else if ("Rotate" in env) this.onRotate(from, env.Rotate.frame);
    else if ("Clear" in env) this.onClear(from, env.Clear.frame);
    else if ("Leave" in env) this.onLeave(from, env.Leave.room_id_hex);
    else if ("DmInvite" in env) this.onDmInvite(from, env.DmInvite);
    else if ("Error" in env) this.onError(from, env.Error.message);
    // Join and Ack: a browser hosts nobody, and has nothing to answer to an Ack.
  }

  private onKeyDelivery(from: string, kd: KeyDeliveryBody): void {
    // Only the host this browser asked may seat or re-key it (anyone holding
    // the account's key could seal one) — and only while the session vouches
    // for that host.
    const host = this.vouchedHost();
    if (!host || from !== host.peerId) return;
    if (this.join?.target !== from || kd.room_id_hex !== this.roomHex || kd.epoch < 1) return;
    const ct = unb64Exact(kd.key_ct_b64, 48); // the 32-byte key and its 16 authentication bytes
    const roomId = unhex(this.roomHex);
    if (!ct || !roomId) return;
    let key: Uint8Array;
    try {
      key = openRoomKey(this.gk, roomId, kd.epoch, this.me, ct);
    } catch {
      return; // not sealed for this browser under this account's key
    }
    if (this.room) {
      const current = this.room.crypto;
      const sameKey = bytesEqual(key, current.key);
      // Re-delivery to a seated member: the host is authoritative over its
      // key and its epoch — a newer epoch, or another key, is adopted (the
      // core: "adopt a newer epoch or a changed key; never regress") — but
      // never a key this browser RETIRED, at whatever epoch the delivery
      // offers it. A party still holding a retired key (a computer removed
      // from the account, a copied profile) and a mailbox that hands an
      // earlier delivery over again must not put a retired key back in place
      // of the room's; "at a newer epoch" would let exactly such a delivery
      // through once the room was founded again under a lower epoch, and the
      // browser would sit on the old key with nothing to bring it back. (The
      // core takes a changed key at any epoch; there the frames travel a
      // dialed peer, and here an untrusted store.)
      if (sameKey && kd.epoch <= current.epoch) {
        // Nothing new — the key held is the room's, the host says: that ends
        // a wait for a key.
        key.fill(0);
      } else {
        if (!sameKey && this.retired(key)) {
          key.fill(0);
          return;
        }
        if (!sameKey) this.retire(current.key);
        current.key.fill(0);
        this.room.crypto = new RoomCrypto(roomId, kd.epoch, key);
        this.room.seenSeq.clear(); // another key, or this one at another epoch: frames start over
      }
      this.keyTaken();
      this.room.members = sanitizeMembers(kd.members, this.me);
    } else {
      // A fresh seat neither — the seat ends with every host restart, and a
      // mailbox that hands the host's Leave over again can end it itself:
      // what is handed over next is then whatever that mailbox wants, and a
      // retired key there would seat this browser under it for good.
      if (this.retired(key)) {
        key.fill(0);
        return;
      }
      this.room = { crypto: new RoomCrypto(roomId, kd.epoch, key), members: sanitizeMembers(kd.members, this.me), mySeq: this.now(), seenSeq: new Map() };
      this.keyTaken();
      this.view.phase = "seated";
    }
    this.view.joinAnswer = "";
    this.changed();
  }

  /** A frame only the host may send (the member list, a rotation): of this
   *  room, from the host this browser asked — one the session still vouches
   *  for — naming that host, opened under the room key, with the room it
   *  opened for; or null. A newer epoch — or the host's own frame under
   *  ANOTHER key, at an epoch not newer than this one (the room founded
   *  again, with no Leave): the room is a key ahead, and the host is asked. */
  private hostFrame(from: string, frame: Sealed, kind: Uint8Array): { room: Room; body: Uint8Array } | null {
    const room = this.room;
    const host = this.vouchedHost();
    if (!room || frame.room_id_hex !== this.roomHex) return null;
    if (!host || from !== host.peerId || from !== this.join?.target || frame.sender !== from) return null;
    if (frame.epoch > room.crypto.epoch) {
      this.keyAhead();
      return null;
    }
    try {
      return { room, body: room.crypto.open(frame, kind) };
    } catch {
      this.keyAhead();
      return null;
    }
  }

  private onMembers(from: string, frame: Sealed): void {
    const opened = this.hostFrame(from, frame, KIND.members);
    if (!opened) return;
    const payload = safeParse(fromUtf8(opened.body));
    const members = asRecord(payload)?.members;
    if (!Array.isArray(members)) return;
    const list: MemberInfo[] = [];
    for (const entry of members) {
      const record = asRecord(entry);
      if (!record || typeof record.peer !== "string" || typeof record.name !== "string") return;
      list.push({ peer: record.peer, name: record.name });
    }
    opened.room.members = sanitizeMembers(list, this.me);
  }

  private onRotate(from: string, frame: Sealed): void {
    const opened = this.hostFrame(from, frame, KIND.rotate);
    if (!opened) return;
    const secret = asRecord(safeParse(fromUtf8(opened.body)));
    // crypto.rs RotationSecret: the room, the epoch that follows, the key.
    if (!secret || secret.room_id_hex !== this.roomHex) return;
    if (typeof secret.next_epoch !== "number" || typeof secret.next_key_b64 !== "string") return;
    const crypto = opened.room.crypto;
    const retiring = crypto.key; // the key so far retires with the rotation
    try {
      crypto.applyRotation({ next_epoch: secret.next_epoch, next_key_b64: secret.next_key_b64 });
    } catch {
      return; // a rotation that does not follow, or a key of the wrong length
    }
    // (A rotation that names the same key again retires nothing: the key is the room's still.)
    if (!bytesEqual(retiring, crypto.key)) this.retire(retiring);
    retiring.fill(0);
    opened.room.seenSeq.clear(); // a new key: frames start over
    this.keyTaken(); // the key came by it — late or not, a box closed for it is open
  }

  /** Any member may ask that the room's history be wiped (rooms.rs `Clear`),
   *  sealed like a chat frame so only a member can. */
  private onClear(from: string, frame: Sealed): void {
    const room = this.room;
    if (!room || frame.room_id_hex !== this.roomHex || from !== frame.sender) return;
    if (frame.epoch > room.crypto.epoch) {
      this.newerEpoch(from);
      return;
    }
    try {
      room.crypto.open(frame, KIND.clear);
    } catch {
      return;
    }
    this.view.room = paneCleared(this.view.room);
    this.changed();
  }

  private onRoomFrame(from: string, frame: Sealed): void {
    const room = this.room;
    if (!room || from !== frame.sender) return; // a frame names the peer it came from
    if (frame.epoch > room.crypto.epoch) {
      this.newerEpoch(from);
      return;
    }
    if (frame.seq <= (room.seenSeq.get(from) ?? 0)) return; // replayed
    let body: Uint8Array;
    try {
      body = room.crypto.open(frame, KIND.chat);
    } catch {
      // Not under the room key. From the host this browser asked, at an epoch
      // not newer than this one, that is the room founded again under another
      // key (a crash, no Leave): the room is a key ahead, and the host is
      // asked — an old line of the host's handed over again is asked over
      // just the same, and the host's word (the key held) ends it.
      // From anyone else it is nothing — and here is a LIMIT, named: a host
      // that founds the room again inside its record's life (300 s), and
      // sends this browser nothing of its own, leaves this browser on the
      // dead key, its box open, until something has it ask again — a reload,
      // a frame of a newer epoch, or the record lapsing and a host being
      // named once more (`applySession`).
      if (from === this.join?.target) this.keyAhead();
      return;
    }
    room.seenSeq.set(from, frame.seq);
    if (!this.withinLineRate(from)) return;
    this.view.room = paneWithLine(this.view.room, {
      id: `room-${frame.epoch}-${from}-${frame.seq}`,
      ts: this.now(),
      side: "them",
      name: this.displayName(from),
      body: roomLineText(fromUtf8(body)),
    });
    this.changed();
  }

  private onLeave(from: string, roomHex: string): void {
    const room = this.room;
    if (!room || roomHex !== this.roomHex) return;
    room.members = room.members.filter((m) => m.peer !== from);
    if (from === this.join?.target) this.unseat("the host left");
    this.changed();
  }

  private onDmFrame(from: string, frame: Sealed): void {
    // Only a computer the session lists, with a proving identity (rooms.rs
    // `dm_allowed`): anyone else's frame is not looked at — and not answered.
    const machine = this.listedMachine(from);
    if (!machine) return;
    if (frame.ct_b64.length > DM_FRAME_MAX_B64) return;
    // Only the pair's own conversation, and the frame must name that computer
    // as its sender (rooms.rs `dm_frame_is_from_the_party`).
    const hex = this.dmHex(from);
    if (frame.room_id_hex !== hex || frame.sender !== from) return;
    let dm = this.dms.get(hex);
    if (!dm || !dm.crypto) {
      // This browser holds nothing of the conversation: ask for its invite
      // (the source's path) — whoever of the pair is lower mints it.
      if (!dm) {
        dm = this.newDm(from);
        this.dms.set(hex, dm);
      }
      this.askForConversation(dm);
      return;
    }
    let body: Uint8Array;
    try {
      body = dm.crypto.open(frame, KIND.chat);
    } catch {
      // The party's frame under another key: the LOWER peer id's key is the
      // conversation's — the lower is asked for its invite, the higher is
      // handed ours; a replayed frame is answered nothing.
      if (frame.seq <= dm.seenSeq) return;
      const now = this.now();
      if (from < this.me) this.askForConversation(dm);
      else if (now - dm.invitedAt >= TIMING.inviteAgainMs) {
        dm.invitedAt = now;
        this.sendInvite(dm);
      }
      return;
    }
    if (frame.seq <= dm.seenSeq) return; // replayed
    dm.seenSeq = frame.seq;
    const text = fromUtf8(body);
    const agent = readAgent(text);
    if (agent) {
      this.onAgentArrived(machine, agent);
      return;
    }
    const human = readHuman(text);
    if (human) this.onHumanArrived(machine, human);
  }

  private onDmInvite(from: string, invite: DmInviteBody): void {
    if (invite.room_id_hex === this.roomHex) return; // never via DM mechanics
    const machine = this.listedMachine(from);
    if (!machine) return; // only an identity the session vouches for
    const hex = this.dmHex(from);
    if (invite.room_id_hex !== hex) return; // only the two-party room of this browser and the sender
    const ct = unb64Exact(invite.key_ct_b64, 48);
    const roomId = unhex(hex);
    if (!ct || !roomId) return;
    let key: Uint8Array;
    try {
      key = openRoomKey(this.gk, roomId, 1, this.me, ct);
    } catch {
      return; // not sealed for this browser: not this browser's to adopt
    }
    let dm = this.dms.get(hex);
    if (dm && dm.key && dm.crypto) {
      // One rule: the key of the LOWER peer id is the conversation's. An
      // invite from below replaces what this browser holds; one from above
      // never does. The same key again adopts nothing.
      if (from >= this.me) return;
      if (bytesEqual(dm.key, key)) {
        key.fill(0);
        return;
      }
      dm.key.fill(0);
      dm.key = key;
      dm.crypto = new RoomCrypto(roomId, 1, key);
      dm.seenSeq = 0; // a new key: frames start over
    } else {
      dm = dm ?? this.newDm(from);
      dm.key = key;
      dm.crypto = new RoomCrypto(roomId, 1, key);
      this.dms.set(hex, dm);
    }
    this.flushPending(dm);
    this.changed();
  }

  private onError(from: string, message: string): void {
    // Only the host this browser asked counts: anyone else's word is not an
    // answer to its Join.
    const answering = this.join !== null && from === this.join.target && this.room === null;
    if (message === JOIN_REFUSED || message.startsWith("room-sealed")) {
      if (answering) {
        this.view.joinAnswer = message;
        if (message.startsWith("room-sealed")) {
          this.view.phase = "sealed";
          this.sealedAt = this.now(); // a latch: it re-arms in five minutes
        }
        this.changed();
      }
      return;
    }
    if (!message.startsWith("unknown-room:")) {
      if (answering) {
        this.view.joinAnswer = message;
        this.changed();
      }
      return;
    }
    const hex = message.slice("unknown-room:".length);
    const machine = this.listedMachine(from);
    if (!machine) return; // only an identity the session vouches for
    if (hex !== this.dmHex(from)) return; // only the conversation of THIS browser and the sender
    const dm = this.dms.get(hex);
    if (dm && dm.key && dm.crypto) {
      // Held: the key goes to the conversation's own party only — and not
      // more often than a lost key needs, whoever asks.
      const now = this.now();
      if (now - dm.invitedAt >= TIMING.inviteAgainMs) {
        dm.invitedAt = now;
        this.sendInvite(dm);
      }
      return;
    }
    // Not held, and the asker is the HIGHER id: this browser is the lower —
    // the only one that mints (rooms.rs). The lower asking has nothing
    // coming: it mints.
    if (from < this.me) return;
    const minted = dm ?? this.newDm(from);
    this.mint(minted);
    this.dms.set(hex, minted);
    if (!minted.crypto) return;
    this.sendInvite(minted);
    this.flushPending(minted);
    this.changed();
  }

  /** An agent frame that arrived in the pair's own conversation: only an
   *  ANSWER to an ask this browser made to that computer is shown, and once
   *  (agent_dm.rs `take_made`). An ask or a stop wakes nothing here. */
  private onAgentArrived(machine: MachineInfo, agent: AgentWire): void {
    if (agent.role !== "reply" && agent.role !== "not-taken") return;
    const peer = machine.chatPeerId;
    const made = peer === null ? null : this.takeMade(agent.call, peer);
    if (!made) return; // an answer to no ask of this browser
    const body = agent.role === "reply" ? clipText(agent.text) : NOT_TAKEN_REPLY;
    this.putTalk(made.machineId, withLine(this.talkOf(made.machineId), "agent", { id: agent.call, ts: this.now(), side: "them", name: "", body }));
    this.syncAsks(made.machineId);
  }

  /** A person's line that arrived in the pair's own conversation: shown once
   *  (a frame the hub delivers again is not the line twice), under the
   *  computer's name — who it is from, as the app's pane says it. */
  private onHumanArrived(machine: MachineInfo, human: HumanWire): void {
    if (!this.withinLineRate(machine.installationId)) return;
    if (this.lineIds.includes(human.id)) return;
    this.lineIds.push(human.id);
    if (this.lineIds.length > REMEMBERED) this.lineIds.splice(0, this.lineIds.length - REMEMBERED);
    this.putTalk(
      machine.installationId,
      withLine(this.talkOf(machine.installationId), "private", { id: human.id, ts: this.now(), side: "them", name: machineName(machine), body: clipText(human.text) }),
    );
  }

  // ---------------------------------------------------------- bookkeeping

  private talkOf(installationId: string): Talk {
    return this.view.talks.get(installationId) ?? emptyTalk();
  }

  private putTalk(installationId: string, talk: Talk): void {
    this.view.talks.set(installationId, talk);
    this.changed();
  }

  /** How many asks of that computer are still outstanding there — the
   *  pane's Stop is for exactly those; the view says the number. */
  private syncAsks(installationId: string): void {
    const now = this.now();
    const asks = this.made.filter((m) => m.machineId === installationId && now - m.sentAt <= OUTSTANDING_MS).length;
    const talk = this.talkOf(installationId);
    if (talk.asks !== asks) this.putTalk(installationId, { ...talk, asks });
  }

  /** Whether `key` is one this browser retired. */
  private retired(key: Uint8Array): boolean {
    return this.retiredKeys.includes(hex(sha256(key)));
  }

  /** A room key this browser let go: by digest, kept a bounded while, so
   *  that no delivery puts it back — here, and past the page where a store
   *  is given for it. */
  private retire(key: Uint8Array): void {
    this.retiredKeys.push(hex(sha256(key)));
    if (this.retiredKeys.length > RETIRED_KEYS_MAX) this.retiredKeys.shift();
    this.deps.retired?.save(this.retiredKeys);
  }

  /** The honest "was not sent" line, in the pane the text was typed in. */
  private lineNotSent(installationId: string, pane: "private" | "agent", id: string, sentence: string): void {
    this.putTalk(installationId, withLine(this.talkOf(installationId), pane, { id, ts: this.now(), side: "not-sent", name: "", body: sentence }));
  }

  private remember(made: Made): void {
    this.made.push(made);
    if (this.made.length > REMEMBERED) this.made.shift();
  }

  /** The ask `call` made to `peer` — and forget it, so a second answer to
   *  the same ask is nobody's. An answer from ANOTHER identity to that call
   *  takes nothing: it is not the computer that was asked. */
  private takeMade(call: string, peer: string): Made | null {
    const at = this.made.findIndex((m) => m.call === call);
    const made = this.made[at];
    if (at < 0 || !made || made.peer !== peer) return null;
    this.made.splice(at, 1);
    return made;
  }

  private forgetMade(call: string): void {
    const at = this.made.findIndex((m) => m.call === call);
    if (at >= 0) this.made.splice(at, 1);
  }

  /** A computer's lines at the most LINES_PER_MACHINE in ten minutes: one
   *  gone wrong cannot flood the panes (the app's own bound). */
  private withinLineRate(key: string): boolean {
    const now = this.now();
    const times = (this.lineTimes.get(key) ?? []).filter((t) => now - t <= LINE_WINDOW_MS);
    if (times.length >= LINES_PER_MACHINE) {
      this.lineTimes.set(key, times);
      return false;
    }
    times.push(now);
    this.lineTimes.set(key, times);
    if (this.lineTimes.size > 256) forgetFirst(this.lineTimes);
    return true;
  }

  private displayName(peer: string): string {
    const member = this.room?.members.find((m) => m.peer === peer);
    if (member && member.name) return member.name;
    const machine = this.session?.machines.find((m) => m.chatPeerId === peer);
    return machine ? machineName(machine) : `${peer.slice(0, 8)}…`;
  }
}

/** JSON, or null for what is not JSON (serde's own answer to it). */
function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** What the hub's refusal of a registration is called. Its 400 is a stale
 *  timestamp (ten minutes): a device's clock that far off. Its 429 is the
 *  hub counting this address's calls: asked to wait, and waited. */
function hubRefused(status: number, what: string): string {
  if (status === 0) return "the chat's mailbox did not answer";
  if (status === 400) return `the chat's mailbox refused the ${what} — this device's clock may be off`;
  if (status === 429) return `the chat's mailbox asked this browser to wait before trying the ${what} again (429)`;
  return `the chat's mailbox refused the ${what} (${status})`;
}

/** Why the account would not register this browser again: the cause, as each
 *  pane says it once the computers are not known. */
function registerAgainWhy(status: number): string {
  if (status === 429) return "the account asked this browser to wait a minute before it registers again";
  // The register route's one retryable refusal: two holders of one key
  // registering in the same instant, nothing of the later one written.
  if (status === 409) return "the account says another session registered this browser's identity in the same instant";
  if (status === 0) return "the account did not answer the registration";
  if (status === 400) return "the account refused the registration — this device's clock may be off";
  return `the account refused to register this browser again (${status})`;
}

/** What the account's refusal to register this browser again is called: the
 *  cause, and — where it is tried again by itself — that. */
function registerAgainProblem(status: number): string {
  if (status === 429) return `${registerAgainWhy(status)} — it is tried again then`;
  if (status === 409) return `${registerAgainWhy(status)} — it is tried again in a minute`;
  return registerAgainWhy(status);
}

/** The record a parsed value is, or null. */
function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** The first key of a bounded map, dropped once it grew past its bound. */
function forgetFirst(map: Map<string, unknown>): void {
  const first = map.keys().next();
  if (!first.done) map.delete(first.value);
}

/** rooms.rs `sanitize_members`, each name as `sanitize_name` keeps it:
 *  parseable peer ids only, never this browser (its own entry is put back,
 *  unnamed), each peer once. */
function sanitizeMembers(list: MemberInfo[], me: string): MemberInfo[] {
  const out: MemberInfo[] = [{ peer: me, name: "" }];
  const seen = new Set<string>([me]);
  for (const m of list) {
    if (seen.has(m.peer) || !isPeerId(m.peer)) continue;
    seen.add(m.peer);
    out.push({ peer: m.peer, name: sanitizeName(m.name) });
  }
  return out;
}
