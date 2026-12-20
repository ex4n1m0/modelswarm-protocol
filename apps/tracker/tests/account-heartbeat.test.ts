// Machine heartbeat (migration 0009 layer): the signed liveness touch at
// POST /api/v1/account/machines/{installationId}/heartbeat — bind-then-beat
// happy path with lastSeenAt surfacing in the machines list, envelope/path
// id mismatch, the unbound and revoked 404s, session expiry via the guard,
// and the frozen exactly-{} body — and the bound on room moves (migration
// 0014): ten an hour, refused beyond, told by `roomAccepted`, and leaving
// free. Same rig as tests/account.test.ts: real route handlers with Request
// objects against MemoryStore via makeRig.

import { beforeEach, describe, expect, it } from "vitest";
import * as signupRoute from "@/app/api/v1/account/signup/route";
import * as machinesRoute from "@/app/api/v1/account/machines/route";
import * as directoryRoute from "@/app/api/v1/account/directory/route";
import * as approveRoute from "@/app/api/v1/account/devices/approve/route";
import * as revokeRoute from "@/app/api/v1/account/machines/[installationId]/revoke/route";
import * as machineHeartbeatRoute from "@/app/api/v1/account/machines/[installationId]/heartbeat/route";
import * as labelRoute from "@/app/api/v1/account/machines/[installationId]/label/route";
import * as deviceStart from "@/app/api/v1/auth/device/start/route";
import * as deviceComplete from "@/app/api/v1/auth/device/complete/route";
import * as claimConfirmRoute from "@/app/api/v1/auth/device/claim-confirm/route";
import { ACCOUNT_SESSION_TTL_MS, ROOM_MOVES_PER_HOUR, ROOM_MOVES_WINDOW_MS, SESSION_TTL_MS } from "@/lib/constants";
import type { KeyPair } from "@/lib/crypto";
import type { AccountMachineRecord } from "@/lib/store";
import { keyPairIds, makeKeypair, makeRig, signedRequest } from "./helpers";

/** A room id: what the app derives from the room word (32 lowercase hex).
 *  The tracker stores it as given and never sees the word. */
const ROOM = "0123456789abcdef0123456789abcdef";
/** A second one: a heartbeat that names it after ROOM is a move. */
const ROOM_2 = "c3".repeat(16);

let rig: ReturnType<typeof makeRig>;
let ipCounter = 1;

beforeEach(() => {
  rig = makeRig({ accountSignupOpen: true });
  ipCounter = 1;
});

const nextIp = () => `198.51.100.${(ipCounter++ % 250) + 1}`;

function jsonPost(path: string, body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`http://tracker.local${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

function withCookie(token: string): Record<string, string> {
  return { cookie: `msw_session=${token}` };
}

function sessionTokenOf(res: Response): string {
  const setCookie = res.headers.get("set-cookie") ?? "";
  const match = /msw_session=([0-9a-f]+)/.exec(setCookie);
  expect(match, `set-cookie carried a session token: ${setCookie}`).not.toBeNull();
  return match![1]!;
}

async function createAccount(userName: string): Promise<{ userId: string; token: string }> {
  const res = await signupRoute.POST(
    jsonPost("/api/v1/account/signup", { userName, password: "Correct-Horse-Battery-42!", displayName: "Test User" }, { "x-forwarded-for": nextIp() }),
  );
  if (res.status !== 201) throw new Error(`signup failed: ${res.status} ${await res.text()}`);
  const body = (await res.json()) as { userId: string };
  return { userId: body.userId, token: sessionTokenOf(res) };
}

/** Full device enrollment (start -> approve via store hook -> complete) that
 *  KEEPS the pairing userCode + deviceCode, so the account claim handshake
 *  can bind it. */
async function enrollMachine(): Promise<{ keys: KeyPair; installationId: string; userCode: string; deviceCode: string; session: string }> {
  const keys = makeKeypair();
  const { installationId, pubKeyB58 } = keyPairIds(keys);
  const startRes = await deviceStart.POST(
    jsonPost("/api/v1/auth/device/start", { installationId, pubKey: pubKeyB58 }, { "x-forwarded-for": nextIp() }),
  );
  if (startRes.status !== 200) throw new Error(`device/start failed: ${startRes.status} ${await startRes.text()}`);
  const start = (await startRes.json()) as { deviceCode: string; userCode: string };
  await rig.store.approveDevice(start.deviceCode);
  const completeRes = await deviceComplete.POST(
    signedRequest(keys, installationId, "", "/api/v1/auth/device/complete", JSON.stringify({ deviceCode: start.deviceCode }), rig.ctx.now, { ip: nextIp() }),
  );
  if (completeRes.status !== 200) throw new Error(`device/complete failed: ${completeRes.status} ${await completeRes.text()}`);
  const session = (await completeRes.json()) as { token: string };
  return { keys, installationId, userCode: start.userCode, deviceCode: start.deviceCode, session: session.token };
}

interface Enrolled {
  keys: KeyPair;
  installationId: string;
  userCode: string;
  deviceCode: string;
  session: string;
}

/** Signed heartbeat POST for `pathId` (defaults to the caller's own id). */
async function beat(m: Enrolled, pathId = m.installationId, body = "{}"): Promise<Response> {
  const req = signedRequest(
    m.keys,
    m.installationId,
    m.session,
    `/api/v1/account/machines/${pathId}/heartbeat`,
    body,
    rig.ctx.now,
  );
  return machineHeartbeatRoute.POST(req, { params: Promise.resolve({ installationId: pathId }) });
}

async function bind(acctToken: string, m: Enrolled): Promise<void> {
  const claim = await approveRoute.POST(
    jsonPost("/api/v1/account/devices/approve", { userCode: m.userCode }, { ...withCookie(acctToken), "x-forwarded-for": nextIp() }),
  );
  if (claim.status !== 202) throw new Error(`claim failed: ${claim.status} ${await claim.text()}`);
  const confirm = await claimConfirmRoute.POST(
    signedRequest(m.keys, m.installationId, "", "/api/v1/auth/device/claim-confirm", JSON.stringify({ deviceCode: m.deviceCode, accept: true }), rig.ctx.now, { ip: nextIp() }),
  );
  if (confirm.status !== 200) throw new Error(`claim-confirm failed: ${confirm.status} ${await confirm.text()}`);
}

interface ListedMachine {
  installationId: string;
  status: string;
  lastSeenAt: string | null;
  roomSuffix: string | null;
}

async function listedMachines(token: string): Promise<ListedMachine[]> {
  const res = await machinesRoute.GET(
    new Request("http://tracker.local/api/v1/account/machines", { headers: withCookie(token) }),
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as { machines: ListedMachine[] }).machines;
}

// ---------------------------------------------------------------------------

describe("machine heartbeat", () => {
  it("bind then heartbeat -> 200 seenAt; lastSeenAt surfaces in store and the machines list", async () => {
    const acct = await createAccount("hb-owner");
    const machine = await enrollMachine();
    await bind(acct.token, machine);

    // Bound but never seen: null in both views (0009's nullable column). The
    // same goes for the room (0013): null until a heartbeat reports one.
    expect((await rig.store.listAccountMachines(acct.userId))[0]!.lastSeenAt).toBeNull();
    expect((await listedMachines(acct.token))[0]!.lastSeenAt).toBeNull();
    expect((await rig.store.listAccountMachines(acct.userId))[0]!.roomId).toBeNull();
    expect((await listedMachines(acct.token))[0]!.roomSuffix).toBeNull();

    const res = await beat(machine);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { seenAt: string };
    expect(body.seenAt).toBe(new Date(rig.nowMs).toISOString());

    // Store: epoch ms; API list: ISO of the same instant.
    expect((await rig.store.listAccountMachines(acct.userId))[0]!.lastSeenAt).toBe(rig.nowMs);
    const listed = (await listedMachines(acct.token))[0]!;
    expect(listed.lastSeenAt).not.toBeNull();
    expect(Date.parse(listed.lastSeenAt!)).toBe(rig.nowMs);
    expect(Date.parse(listed.lastSeenAt!)).toBeGreaterThan(0);
  });

  it("envelope installationId != path id -> 404 unknown_machine, nothing touched", async () => {
    const acct = await createAccount("hb-mismatch");
    const machine = await enrollMachine();
    const other = await enrollMachine();
    await bind(acct.token, machine);

    // Valid signature + valid session, but the path names another machine.
    const res = await beat(machine, other.installationId);
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("unknown_machine");
    expect((await rig.store.listAccountMachines(acct.userId))[0]!.lastSeenAt).toBeNull();
  });

  it("enrolled but unbound installation -> 404 unknown_machine", async () => {
    await createAccount("hb-unbound");
    const machine = await enrollMachine();
    const res = await beat(machine);
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("unknown_machine");
  });

  it("revoked machine -> 404; the row keeps its last touch", async () => {
    const acct = await createAccount("hb-revoked");
    const machine = await enrollMachine();
    await bind(acct.token, machine);
    expect((await beat(machine)).status).toBe(200);

    const revokeRes = await revokeRoute.POST(
      new Request(`http://tracker.local/api/v1/account/machines/${machine.installationId}/revoke`, {
        method: "POST",
        headers: { "content-type": "application/json", ...withCookie(acct.token) },
      }),
      { params: Promise.resolve({ installationId: machine.installationId }) },
    );
    expect(revokeRes.status).toBe(200);

    const after = await beat(machine);
    expect(after.status).toBe(404);
    expect(((await after.json()) as { error: { code: string } }).error.code).toBe("unknown_machine");
    const row = (await rig.store.listAccountMachines(acct.userId))[0]!;
    expect(row.status).toBe("revoked");
    expect(row.lastSeenAt).toBe(rig.nowMs); // frozen at the last successful touch
  });

  it("expired device session -> 401 via the guard, lastSeenAt untouched", async () => {
    const acct = await createAccount("hb-expired");
    const machine = await enrollMachine();
    await bind(acct.token, machine);
    rig.advance(SESSION_TTL_MS + 1);
    const res = await beat(machine);
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("unauthorized");
    expect((await rig.store.listAccountMachines(acct.userId))[0]!.lastSeenAt).toBeNull();
  });

  it("the body is {} or the contact fields — unknown keys are 400 invalid_body", async () => {
    const acct = await createAccount("hb-body");
    const machine = await enrollMachine();
    await bind(acct.token, machine);
    const res = await beat(machine, machine.installationId, JSON.stringify({ leaseId: "0".repeat(32) }));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("invalid_body");
    expect((await rig.store.listAccountMachines(acct.userId))[0]!.lastSeenAt).toBeNull();
  });

  it("contact fields: signaling id maps the machine, null clears it, displayName fills a NULL label once", async () => {
    const acct = await createAccount("hb-contact");
    const machine = await enrollMachine();
    await bind(acct.token, machine);
    const row = () => (async () => (await rig.store.listAccountMachines(acct.userId))[0])();

    // Claim-handshake bind carries no label; the heartbeat names it.
    expect((await row()).label).toBeNull();
    const nameIt = await beat(machine, machine.installationId, JSON.stringify({ displayName: "Den PC" }));
    expect(nameIt.status).toBe(200);
    expect((await row())).toMatchObject({ label: "Den PC", signalingDeviceId: null });

    // Share the signaling id; then clear it (sharing off).
    const share = await beat(machine, machine.installationId, JSON.stringify({ signalingDeviceId: "0123456789abcdef" }));
    expect(share.status).toBe(200);
    expect((await row()).signalingDeviceId).toBe("0123456789abcdef");
    const unshare = await beat(machine, machine.installationId, JSON.stringify({ signalingDeviceId: null }));
    expect(unshare.status).toBe(200);
    expect((await row()).signalingDeviceId).toBeNull();

    // A later displayName never renames a named machine; a malformed id is
    // rejected with nothing written.
    await beat(machine, machine.installationId, JSON.stringify({ displayName: "Ignore" }));
    expect((await row()).label).toBe("Den PC");
    const bad = await beat(machine, machine.installationId, JSON.stringify({ signalingDeviceId: "not-hex!" }));
    expect(bad.status).toBe(400);
    expect((await row()).lastSeenAt).toBe(rig.nowMs); // untouched by the 400
  });

  it("label (2026-12-20): a heartbeat that carries the machine's own name SETS it, over a name given on the website; absent keeps it; malformed refuses the whole payload", async () => {
    const acct = await createAccount("hb-label");
    const machine = await enrollMachine();
    await bind(acct.token, machine);
    const row = () => (async () => (await rig.store.listAccountMachines(acct.userId))[0])();
    /** What the machines of the room read for this one (it is in its room from its first beat). */
    const directoryLabel = async () => {
      const res = await directoryRoute.GET(
        signedRequest(machine.keys, machine.installationId, machine.session, "/api/v1/account/directory", undefined, rig.ctx.now),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { machines: Array<{ label: string | null }> };
      return body.machines[0]!.label;
    };

    // The website names the machine first — its rename route.
    const rename = await labelRoute.POST(
      jsonPost(
        "/api/v1/account/machines/" + machine.installationId + "/label",
        { label: "Website name" },
        { ...withCookie(acct.token), "x-forwarded-for": nextIp() },
      ),
      { params: Promise.resolve({ installationId: machine.installationId }) },
    );
    expect(rename.status).toBe(200);
    expect((await row()).label).toBe("Website name");

    // The machine's own heartbeat says its name: set, not only filled in —
    // and every list reads it there.
    const told = await beat(machine, machine.installationId, JSON.stringify({ roomId: ROOM, label: "Studio PC" }));
    expect(told.status).toBe(200);
    expect((await row()).label).toBe("Studio PC");
    expect(await directoryLabel()).toBe("Studio PC");

    // Absent keeps it: the heartbeats after the name landed rename nothing,
    // and displayName still never renames a named machine.
    expect((await beat(machine)).status).toBe(200);
    expect((await beat(machine, machine.installationId, JSON.stringify({ displayName: "Ignore me" }))).status).toBe(200);
    expect((await row()).label).toBe("Studio PC");

    // Malformed: the strict schema refuses the WHOLE payload — the contact
    // fields riding along never land.
    for (const bad of ["", "   ", "x".repeat(65)]) {
      const res = await beat(machine, machine.installationId, JSON.stringify({ label: bad, signalingDeviceId: "0123456789abcdef" }));
      expect(res.status, "label " + JSON.stringify(bad)).toBe(400);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("invalid_body");
    }
    expect(await row()).toMatchObject({ label: "Studio PC", signalingDeviceId: null });

    // A revoked machine's heartbeat is 404 and names nothing.
    const revoked = await revokeRoute.POST(
      new Request("http://tracker.local/api/v1/account/machines/" + machine.installationId + "/revoke", {
        method: "POST",
        headers: { "content-type": "application/json", ...withCookie(acct.token) },
      }),
      { params: Promise.resolve({ installationId: machine.installationId }) },
    );
    expect(revoked.status).toBe(200);
    expect((await beat(machine, machine.installationId, JSON.stringify({ label: "Too late" }))).status).toBe(404);
    expect((await row()).label).toBe("Studio PC");
  });

  it("room field (0013): a present roomId stores it, null clears it, absent keeps it; malformed ids are 400 invalid_body", async () => {
    const acct = await createAccount("hb-room");
    const machine = await enrollMachine();
    await bind(acct.token, machine);
    const row = () => (async () => (await rig.store.listAccountMachines(acct.userId))[0])();

    const join = await beat(machine, machine.installationId, JSON.stringify({ roomId: ROOM }));
    expect(join.status).toBe(200);
    expect((await row()).roomId).toBe(ROOM);
    // The website's machine list carries the room too.
    expect((await listedMachines(acct.token))[0]!.roomSuffix).toBe(ROOM.slice(-8));

    // Absent keeps the stored one — a bare liveness payload, or one that
    // names only other contact fields.
    expect((await beat(machine)).status).toBe(200);
    expect((await beat(machine, machine.installationId, JSON.stringify({ displayName: "Den PC" }))).status).toBe(200);
    expect((await row()).roomId).toBe(ROOM);

    // Present null: the machine left its room.
    const leave = await beat(machine, machine.installationId, JSON.stringify({ roomId: null }));
    expect(leave.status).toBe(200);
    expect((await row()).roomId).toBeNull();
    expect((await listedMachines(acct.token))[0]!.roomSuffix).toBeNull();

    // A malformed id refuses the WHOLE payload (strict schema, before any
    // store call): the contact fields riding along with it never land.
    expect((await beat(machine, machine.installationId, JSON.stringify({ roomId: ROOM }))).status).toBe(200);
    for (const bad of ["", "0123456789abcdef", ROOM.slice(0, 31), `${ROOM}0`, ROOM.toUpperCase(), "not-hex!"]) {
      const res = await beat(
        machine,
        machine.installationId,
        JSON.stringify({ roomId: bad, signalingDeviceId: "0123456789abcdef", displayName: "Never Lands" }),
      );
      expect(res.status, `roomId ${JSON.stringify(bad)}`).toBe(400);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("invalid_body");
    }
    expect(await row()).toMatchObject({ roomId: ROOM, signalingDeviceId: null, label: "Den PC" });
  });

  it("chat identity (0015): said in a heartbeat, stored and named in the directory; not said in the next one, cleared; malformed is 400 invalid_body", async () => {
    const acct = await createAccount("hb-chat");
    const machine = await enrollMachine();
    await bind(acct.token, machine);
    const row = async () => (await rig.store.listAccountMachines(acct.userId))[0]!;
    // A libp2p Ed25519 peer id: 52 base58 characters (no 0, O, I, l).
    const CHAT = `12D3KooW${"a".repeat(44)}`;
    // An Ed25519 signature as base64: 88 characters ending in "==".
    const PROOF = `${"A".repeat(86)}==`;
    const say = (chat: Record<string, unknown>) =>
      beat(machine, machine.installationId, JSON.stringify(chat));

    // Said with its proof, in the heartbeat that enters a room.
    const said = await say({ roomId: ROOM, chatPeerId: CHAT, chatPeerProof: PROOF });
    expect(said.status).toBe(200);
    expect(await row()).toMatchObject({ chatPeerId: CHAT, chatPeerProof: PROOF });
    // The directory names both: the machines of the room check the proof before they talk.
    const dir = await directoryRoute.GET(
      signedRequest(machine.keys, machine.installationId, machine.session, "/api/v1/account/directory", undefined, rig.ctx.now),
    );
    expect(dir.status).toBe(200);
    const listed = (await dir.json()) as {
      machines: Array<{ chatPeerId: string | null; chatPeerProof: string | null; roomId: string | null }>;
    };
    expect(listed.machines.map((entry) => [entry.chatPeerId, entry.chatPeerProof, entry.roomId])).toEqual([[CHAT, PROOF, ROOM]]);

    // NOT said in the next heartbeat: cleared — a machine on a build without
    // the identity stops being talkable at once.
    expect((await beat(machine)).status).toBe(200);
    expect(await row()).toMatchObject({ chatPeerId: null, chatPeerProof: null, roomId: ROOM });
    // Said again, then a present null: cleared the same way.
    expect((await say({ chatPeerId: CHAT, chatPeerProof: PROOF })).status).toBe(200);
    expect((await row()).chatPeerId).toBe(CHAT);
    expect((await say({ chatPeerId: null })).status).toBe(200);
    expect(await row()).toMatchObject({ chatPeerId: null, chatPeerProof: null });

    // Malformed refuses the WHOLE payload (strict schema, before any store
    // call): what rides along never lands.
    const bad = [
      { chatPeerId: "" },
      { chatPeerId: "12D3KooW0" },
      { chatPeerId: "lO0I" },
      { chatPeerId: "has space" },
      { chatPeerId: `12D3KooW${"a".repeat(43)}` }, // one short
      { chatPeerId: `12D3KooW${"a".repeat(44)}0` }, // one long, and a 0
      { chatPeerId: `12D3KooW${"l".repeat(44)}` }, // a base58 letter that is not
      { chatPeerId: `11${"a".repeat(50)}` }, // not the identity prefix of an Ed25519 key
      { chatPeerId: CHAT }, // without its proof
      { chatPeerId: CHAT, chatPeerProof: "short" },
      { chatPeerId: CHAT, chatPeerProof: `${"A".repeat(85)}==` },
      { chatPeerProof: PROOF }, // a proof without its identity
      { chatPeerId: null, chatPeerProof: PROOF },
    ];
    for (const body of bad) {
      const res = await say({ ...body, displayName: "Never Lands" });
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("invalid_body");
    }
    expect(await row()).toMatchObject({ chatPeerId: null, chatPeerProof: null, label: null });
  });
});

// ---------------------------------------------------------------------------
// Room moves (migration 0014). A room id can be computed only by a machine
// of the account, so a machine that is still in the account could otherwise
// find out which rooms exist by trying words one by one — move in, read the
// directory. Every heartbeat below is signed and goes through the route. A
// move is a heartbeat naming an id other than the stored room; leaving (a
// present null) never is one.

interface HeartbeatReply {
  seenAt: string;
  sessionExpiresAt: string;
  roomAccepted?: boolean;
}

/** A machine bound to a fresh account, and its row through the store. */
async function boundMachine(userName: string): Promise<{ machine: Enrolled; row: () => Promise<AccountMachineRecord> }> {
  const acct = await createAccount(userName);
  const machine = await enrollMachine();
  await bind(acct.token, machine);
  return { machine, row: async () => (await rig.store.listAccountMachines(acct.userId))[0]! };
}

/** One heartbeat carrying `roomId` (null = leave); asserts 200, hands back the reply. */
async function beatRoom(m: Enrolled, roomId: string | null): Promise<HeartbeatReply> {
  const res = await beat(m, m.installationId, JSON.stringify({ roomId }));
  expect(res.status).toBe(200);
  return (await res.json()) as HeartbeatReply;
}

/** The rooms of the caller's machine directory — itself included, so its own
 *  row shows the room the list is scoped by. */
async function directoryRooms(m: Enrolled): Promise<string[]> {
  const res = await directoryRoute.GET(
    signedRequest(m.keys, m.installationId, m.session, "/api/v1/account/directory", undefined, rig.ctx.now),
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as { machines: Array<{ roomId: string | null }> };
  return body.machines.map((entry) => entry.roomId as string);
}

describe("room moves (0014)", () => {
  it("ten moves in the window are taken; the eleventh is not — the room stays, the heartbeat still counts", async () => {
    const { machine, row } = await boundMachine("hb-moves");
    // Alternating two rooms: every heartbeat is a move.
    const asked = (i: number) => (i % 2 === 0 ? ROOM : ROOM_2);
    for (let i = 0; i < ROOM_MOVES_PER_HOUR; i++) {
      expect((await beatRoom(machine, asked(i))).roomAccepted, `move ${i + 1}`).toBe(true);
      expect((await row()).roomId).toBe(asked(i));
    }
    const tenth = asked(ROOM_MOVES_PER_HOUR - 1);
    const openedAt = rig.nowMs;
    expect(await row()).toMatchObject({ roomMoves: ROOM_MOVES_PER_HOUR, roomWindowStartedAt: openedAt });

    // Over the limit. The move is refused — but only the move.
    rig.advance(60_000);
    const refused = await beatRoom(machine, asked(ROOM_MOVES_PER_HOUR));
    expect(refused.roomAccepted).toBe(false);
    // A fresh touch...
    expect(refused.seenAt).toBe(new Date(rig.nowMs).toISOString());
    expect(await row()).toMatchObject({
      roomId: tenth,
      roomMoves: ROOM_MOVES_PER_HOUR + 1, // the refused one still counts
      roomWindowStartedAt: openedAt,
      lastSeenAt: rig.nowMs,
    });
    // ... the directory still scoped to the tenth room...
    expect(await directoryRooms(machine)).toEqual([tenth]);
    // ... and the session extended as for any accepted heartbeat.
    expect((await rig.store.getSession(machine.session))?.expiresAt).toBe(rig.nowMs + ACCOUNT_SESSION_TTL_MS);
  });

  it("repeating the SAME room never uses up the allowance: thirty heartbeats in one room leave all ten moves", async () => {
    const { machine, row } = await boundMachine("hb-repeats");
    const inRoom = async (count: number) => {
      for (let i = 0; i < count; i++) {
        expect((await beatRoom(machine, ROOM)).roomAccepted, `heartbeat ${i + 1}`).toBe(true);
      }
    };
    // Into the room: the join is a move, and the only one of the thirty.
    await inRoom(30);
    const openedAt = rig.nowMs;
    expect(await row()).toMatchObject({ roomId: ROOM, roomMoves: 1, roomWindowStartedAt: openedAt });

    // An hour later that window has closed — and no repeat opened another.
    rig.advance(ROOM_MOVES_WINDOW_MS);
    await inRoom(30);
    expect(await row()).toMatchObject({ roomId: ROOM, roomMoves: 1, roomWindowStartedAt: openedAt });

    // So the ten moves that follow are all taken, the first opening a new window...
    rig.advance(60_000); // a fresh per-installation rate window
    for (let i = 0; i < ROOM_MOVES_PER_HOUR; i++) {
      expect((await beatRoom(machine, i % 2 === 0 ? ROOM_2 : ROOM)).roomAccepted, `move ${i + 1}`).toBe(true);
    }
    expect(await row()).toMatchObject({ roomId: ROOM, roomMoves: ROOM_MOVES_PER_HOUR, roomWindowStartedAt: rig.nowMs });
    // ... and the eleventh is over the limit.
    expect((await beatRoom(machine, ROOM_2)).roomAccepted).toBe(false);
    expect(await row()).toMatchObject({ roomId: ROOM, roomMoves: ROOM_MOVES_PER_HOUR + 1 });
  });

  // Leaving — a present null — is not a move (review, 2026-11-30): it is
  // always taken, costs nothing and opens no window. A leave tells the
  // caller nothing about which rooms exist, and a machine over its limit
  // that pressed "Leave" used to stay in its old room's trust group for up
  // to an hour while its user believed they had left.
  it("leaving is free: over the limit it is still taken — the machine is in no room — and the allowance is exactly what it was", async () => {
    const { machine, row } = await boundMachine("hb-leave-limit");
    // The allowance spent on moves between rooms, so that the machine ends
    // in one...
    const asked = (i: number) => (i % 2 === 0 ? ROOM : ROOM_2);
    for (let i = 0; i < ROOM_MOVES_PER_HOUR; i++) {
      expect((await beatRoom(machine, asked(i))).roomAccepted, `move ${i + 1}`).toBe(true);
    }
    const openedAt = rig.nowMs;
    const tenth = asked(ROOM_MOVES_PER_HOUR - 1);
    // ... and a move over the limit refused, as anywhere else.
    rig.advance(60_000);
    expect((await beatRoom(machine, asked(ROOM_MOVES_PER_HOUR))).roomAccepted).toBe(false);
    const spent = await row();
    expect(spent).toMatchObject({ roomId: tenth, roomMoves: ROOM_MOVES_PER_HOUR + 1, roomWindowStartedAt: openedAt });

    // Out of moves — and leaving is taken all the same: an ordinary
    // heartbeat otherwise.
    const left = await beatRoom(machine, null);
    expect(left.roomAccepted).toBe(true);
    expect(left.seenAt).toBe(new Date(rig.nowMs).toISOString());
    expect(await row()).toMatchObject({
      roomId: null,
      roomMoves: spent.roomMoves,
      roomWindowStartedAt: openedAt,
      lastSeenAt: rig.nowMs,
    });
    expect(await directoryRooms(machine)).toEqual([]);
    expect((await rig.store.getSession(machine.session))?.expiresAt).toBe(rig.nowMs + ACCOUNT_SESSION_TTL_MS);

    // It bought nothing: naming a room — the one it just left, or any other
    // — is refused as before, and still counts.
    expect((await beatRoom(machine, tenth)).roomAccepted).toBe(false);
    expect(await row()).toMatchObject({ roomId: null, roomMoves: spent.roomMoves + 1, roomWindowStartedAt: openedAt });
    expect(await directoryRooms(machine)).toEqual([]);
  });

  it("leaving opens no window and counts nothing: a machine that never moved, leaves, then enters — the entry is its first move", async () => {
    const { machine, row } = await boundMachine("hb-leave-first");
    // Never moved: in no room, no window, nothing counted.
    expect(await row()).toMatchObject({ roomId: null, roomMoves: 0, roomWindowStartedAt: null });

    // It leaves — there is no room to leave — and nothing is counted for it.
    expect((await beatRoom(machine, null)).roomAccepted).toBe(true);
    expect(await row()).toMatchObject({ roomId: null, roomMoves: 0, roomWindowStartedAt: null });

    // Then it enters: its FIRST move, and the one that opens the window —
    // at its own time.
    rig.advance(60_000);
    const enteredAt = rig.nowMs;
    expect((await beatRoom(machine, ROOM)).roomAccepted).toBe(true);
    expect(await row()).toMatchObject({ roomId: ROOM, roomMoves: 1, roomWindowStartedAt: enteredAt });

    // In a room now, and the leave is free here too: the one move it has
    // made is still its only one...
    expect((await beatRoom(machine, null)).roomAccepted).toBe(true);
    expect(await row()).toMatchObject({ roomId: null, roomMoves: 1, roomWindowStartedAt: enteredAt });

    // ... so the next entry is the SECOND move of the window the first entry
    // opened — not the third of one the leave did.
    expect((await beatRoom(machine, ROOM_2)).roomAccepted).toBe(true);
    expect(await row()).toMatchObject({ roomId: ROOM_2, roomMoves: 2, roomWindowStartedAt: enteredAt });
  });

  it("an hour on, a leave opens no new window either — the entry after it does", async () => {
    const { machine, row } = await boundMachine("hb-leave-closed");
    expect((await beatRoom(machine, ROOM)).roomAccepted).toBe(true);
    const openedAt = rig.nowMs;

    // An hour later that window has closed. The leave is free — and is not
    // the first move of a next one.
    rig.advance(ROOM_MOVES_WINDOW_MS);
    expect((await beatRoom(machine, null)).roomAccepted).toBe(true);
    expect(await row()).toMatchObject({ roomId: null, roomMoves: 1, roomWindowStartedAt: openedAt });

    // The entry that follows is: the window opens at ITS time, with it as
    // the first move.
    rig.advance(60_000);
    expect((await beatRoom(machine, ROOM_2)).roomAccepted).toBe(true);
    expect(await row()).toMatchObject({ roomId: ROOM_2, roomMoves: 1, roomWindowStartedAt: rig.nowMs });
  });

  it("null while already in no room is a repeat: accepted, and nothing counted — over the limit too, where an id would count as a refused try", async () => {
    const { machine, row } = await boundMachine("hb-leave-repeat");
    // Never in a room: accepted, and no move.
    expect((await beatRoom(machine, null)).roomAccepted).toBe(true);
    expect(await row()).toMatchObject({ roomId: null, roomMoves: 0, roomWindowStartedAt: null });

    // Over the limit, and in no room: the allowance spent on moves, the
    // leave free.
    const asked = (i: number) => (i % 2 === 0 ? ROOM : ROOM_2);
    for (let i = 0; i < ROOM_MOVES_PER_HOUR; i++) {
      expect((await beatRoom(machine, asked(i))).roomAccepted, `move ${i + 1}`).toBe(true);
    }
    const openedAt = rig.nowMs;
    rig.advance(60_000);
    expect((await beatRoom(machine, null)).roomAccepted).toBe(true);
    const left = await row();
    expect(left).toMatchObject({ roomId: null, roomMoves: ROOM_MOVES_PER_HOUR, roomWindowStartedAt: openedAt });

    // Asking again to stay in no room costs nothing...
    expect((await beatRoom(machine, null)).roomAccepted).toBe(true);
    expect(await row()).toMatchObject({
      roomId: null,
      roomMoves: left.roomMoves,
      roomWindowStartedAt: left.roomWindowStartedAt,
      lastSeenAt: rig.nowMs,
    });

    // ... while naming a room is still a refused try that counts.
    expect((await beatRoom(machine, ROOM)).roomAccepted).toBe(false);
    expect(await row()).toMatchObject({ roomId: null, roomMoves: left.roomMoves + 1, roomWindowStartedAt: left.roomWindowStartedAt });
  });

  it("the window is fixed and an hour long: a move is taken again exactly when it has closed, and the count starts over", async () => {
    const { machine, row } = await boundMachine("hb-window");
    // Always the other room: every heartbeat is a move.
    const move = async () => beatRoom(machine, (await row()).roomId === ROOM ? ROOM_2 : ROOM);
    for (let i = 0; i < ROOM_MOVES_PER_HOUR; i++) {
      expect((await move()).roomAccepted, `move ${i + 1}`).toBe(true);
    }
    const openedAt = rig.nowMs;
    const tenth = (await row()).roomId;
    expect((await move()).roomAccepted).toBe(false);

    // One millisecond short of the hour the window is still open.
    rig.advance(ROOM_MOVES_WINDOW_MS - 1);
    expect((await move()).roomAccepted).toBe(false);
    expect(await row()).toMatchObject({ roomId: tenth, roomMoves: ROOM_MOVES_PER_HOUR + 2, roomWindowStartedAt: openedAt });

    // At the hour it has closed: the move is taken, opens the next window and is its first.
    rig.advance(1);
    expect((await move()).roomAccepted).toBe(true);
    expect(await row()).toMatchObject({ roomMoves: 1, roomWindowStartedAt: rig.nowMs });

    // With the whole allowance back: ten taken, the eleventh refused again.
    for (let i = 1; i < ROOM_MOVES_PER_HOUR; i++) {
      expect((await move()).roomAccepted, `move ${i + 1}`).toBe(true);
    }
    expect((await move()).roomAccepted).toBe(false);
    expect(await row()).toMatchObject({ roomMoves: ROOM_MOVES_PER_HOUR + 1, roomWindowStartedAt: rig.nowMs });
  });

  it("a heartbeat without roomId gets no roomAccepted, and moves nothing", async () => {
    const { machine, row } = await boundMachine("hb-no-room-id");
    const bare = await beat(machine);
    expect(bare.status).toBe(200);
    expect(await bare.json()).toEqual({
      seenAt: new Date(rig.nowMs).toISOString(),
      sessionExpiresAt: new Date(rig.nowMs + ACCOUNT_SESSION_TTL_MS).toISOString(),
    });
    // Other contact fields without a roomId neither.
    const named = await beat(machine, machine.installationId, JSON.stringify({ displayName: "Den PC", signalingDeviceId: null }));
    expect(named.status).toBe(200);
    expect(await named.json()).not.toHaveProperty("roomAccepted");

    // A bare heartbeat after a move: liveness only — the room, the window and the count stay.
    expect((await beatRoom(machine, ROOM)).roomAccepted).toBe(true);
    const afterMove = await row();
    rig.advance(60_000);
    expect((await beat(machine)).status).toBe(200);
    expect(await row()).toMatchObject({
      roomId: ROOM,
      roomMoves: afterMove.roomMoves,
      roomWindowStartedAt: afterMove.roomWindowStartedAt,
      lastSeenAt: rig.nowMs,
    });
  });

  it("accountMachineRoom: undefined without an active binding, null for a machine in no room, the room otherwise", async () => {
    const acct = await createAccount("hb-room-read");
    const machine = await enrollMachine();
    // Enrolled (it holds a session), never bound.
    expect(await rig.store.accountMachineRoom(machine.installationId)).toBeUndefined();

    // Bound, but it never reported a room.
    await bind(acct.token, machine);
    expect(await rig.store.accountMachineRoom(machine.installationId)).toBeNull();

    await beatRoom(machine, ROOM);
    expect(await rig.store.accountMachineRoom(machine.installationId)).toBe(ROOM);
    await beatRoom(machine, null);
    expect(await rig.store.accountMachineRoom(machine.installationId)).toBeNull();

    // Revoked: no active row — the same undefined as for a machine nobody ever bound.
    await rig.store.revokeAccountMachine(acct.userId, machine.installationId);
    expect(await rig.store.accountMachineRoom(machine.installationId)).toBeUndefined();
    expect(await rig.store.accountMachineRoom("never-bound")).toBeUndefined();
  });

  it("a machine that is bound again starts in no room but keeps its used-up allowance", async () => {
    const { machine, row } = await boundMachine("hb-rebind");
    const acct = { userId: (await row()).userId };
    for (let i = 0; i < ROOM_MOVES_PER_HOUR; i++) {
      await beatRoom(machine, i % 2 === 0 ? ROOM : ROOM_2);
    }
    const usedUp = await row();
    expect(usedUp.roomMoves).toBe(ROOM_MOVES_PER_HOUR);

    // The re-bind clears the room (a binding starts in no room) — and nothing else.
    expect(
      await rig.store.bindMachineToAccount({ userId: acct.userId, installationId: machine.installationId, label: "Again", now: rig.ctx.now() }),
    ).toBe("created");
    expect(await row()).toMatchObject({ status: "active", label: "Again", roomId: null, roomMoves: usedUp.roomMoves, roomWindowStartedAt: usedUp.roomWindowStartedAt });

    // So the machine that signed in again can move no more than before.
    expect((await beatRoom(machine, ROOM)).roomAccepted).toBe(false);
    expect(await row()).toMatchObject({ roomId: null, roomMoves: ROOM_MOVES_PER_HOUR + 1 });
  });
});
