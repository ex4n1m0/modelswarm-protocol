// Room-scoped machine directory (migration 0013): GET /api/v1/account/directory
// answers a machine with its own account's ACTIVE machines that are in the
// CALLER'S room, itself included. Machines of the same account in other
// rooms, and machines in no room, do not see each other; a caller in no room
// gets an empty list. Machines join by the device sign-in (ADR-046) and
// report their room in the signed heartbeat. Same rig as
// tests/account-login.test.ts: real route handlers with Request objects
// against MemoryStore via makeRig.

import { beforeEach, describe, expect, it } from "vitest";
import * as signupRoute from "@/app/api/v1/account/signup/route";
import * as machinesRoute from "@/app/api/v1/account/machines/route";
import * as directoryRoute from "@/app/api/v1/account/directory/route";
import * as machineHeartbeatRoute from "@/app/api/v1/account/machines/[installationId]/heartbeat/route";
import * as deviceStart from "@/app/api/v1/auth/device/start/route";
import * as loginRoute from "@/app/api/v1/auth/device/login/route";
import type { KeyPair } from "@/lib/crypto";
import { enroll, keyPairIds, makeKeypair, makeRig, signedRequest } from "./helpers";

const PASSWORD = "Correct-Horse-Battery-42!";
/** Room ids: what the app derives from the room word (32 lowercase hex).
 *  The tracker stores them as given and never sees a word. */
const ROOM_A = "a1".repeat(16);
const ROOM_B = "b2".repeat(16);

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

interface Account {
  userId: string;
  cookie: string;
}

async function createAccount(userName: string): Promise<Account> {
  const res = await signupRoute.POST(
    jsonPost("/api/v1/account/signup", { userName, password: PASSWORD, displayName: "Test User" }, { "x-forwarded-for": nextIp() }),
  );
  if (res.status !== 201) throw new Error(`signup failed: ${res.status} ${await res.text()}`);
  const body = (await res.json()) as { userId: string };
  const setCookie = res.headers.get("set-cookie") ?? "";
  const token = /msw_session=([0-9a-f]+)/.exec(setCookie)?.[1];
  if (!token) throw new Error(`signup set no session cookie: ${setCookie}`);
  return { userId: body.userId, cookie: `msw_session=${token}` };
}

interface Device {
  keys: KeyPair;
  installationId: string;
}

interface SignedIn extends Device {
  session: string;
}

/** Introduce a device: /auth/device/start registers its public key, which
 *  the sign-in envelope is verified against. */
async function introduceDevice(): Promise<Device> {
  const keys = makeKeypair();
  const { installationId, pubKeyB58 } = keyPairIds(keys);
  const res = await deviceStart.POST(
    jsonPost("/api/v1/auth/device/start", { installationId, pubKey: pubKeyB58 }, { "x-forwarded-for": nextIp() }),
  );
  if (res.status !== 200) throw new Error(`device/start failed: ${res.status} ${await res.text()}`);
  return { keys, installationId };
}

async function signInOk(device: Device, userName: string): Promise<SignedIn> {
  const res = await loginRoute.POST(
    signedRequest(
      device.keys,
      device.installationId,
      "",
      "/api/v1/auth/device/login",
      JSON.stringify({ userName, password: PASSWORD }),
      rig.ctx.now,
      { ip: nextIp() },
    ),
  );
  if (res.status !== 200) throw new Error(`login failed: ${res.status} ${await res.text()}`);
  return { ...device, session: ((await res.json()) as { token: string }).token };
}

function beat(m: SignedIn, body = "{}"): Promise<Response> {
  return machineHeartbeatRoute.POST(
    signedRequest(
      m.keys,
      m.installationId,
      m.session,
      `/api/v1/account/machines/${m.installationId}/heartbeat`,
      body,
      rig.ctx.now,
      { ip: nextIp() },
    ),
    { params: Promise.resolve({ installationId: m.installationId }) },
  );
}

function directory(m: SignedIn): Promise<Response> {
  return directoryRoute.GET(
    signedRequest(m.keys, m.installationId, m.session, "/api/v1/account/directory", undefined, rig.ctx.now, { ip: nextIp() }),
  );
}

/** A machine of `userName`'s account that signed in and heartbeated `room`. */
async function machineInRoom(userName: string, room: string, displayName?: string): Promise<SignedIn> {
  const m = await signInOk(await introduceDevice(), userName);
  const res = await beat(m, JSON.stringify({ roomId: room, ...(displayName ? { displayName } : {}) }));
  if (res.status !== 200) throw new Error(`heartbeat failed: ${res.status} ${await res.text()}`);
  return m;
}

interface DirectoryRow {
  installationId: string;
  label: string | null;
  lastSeenAt: string | null;
  signalingDeviceId: string | null;
  roomId: string | null;
  chatPeerId: string | null;
  chatPeerProof: string | null;
}

async function directoryRows(m: SignedIn): Promise<DirectoryRow[]> {
  const res = await directory(m);
  if (res.status !== 200) throw new Error(`directory failed: ${res.status} ${await res.text()}`);
  return (await res.json()).machines;
}

/** The installations a machine's directory lists, sorted: the row order is
 *  bind time then id, which is not what these tests are about. */
async function listedIds(m: SignedIn): Promise<string[]> {
  return (await directoryRows(m)).map((row) => row.installationId).sort();
}

async function machinesOf(cookie: string): Promise<Array<{ installationId: string; status: string; roomSuffix: string | null }>> {
  const res = await machinesRoute.GET(
    new Request("http://tracker.local/api/v1/account/machines", { headers: { cookie, "x-forwarded-for": nextIp() } }),
  );
  if (res.status !== 200) throw new Error(`machines failed: ${res.status} ${await res.text()}`);
  return (await res.json()).machines;
}

/** One account, four machines: two in room A, one in room B, and one in no
 *  room — bound, active and heartbeating, but it never reported a roomId (a
 *  heartbeat without one leaves the room unset). */
async function twoRoomsAndALoner(): Promise<{ acct: Account; a1: SignedIn; a2: SignedIn; b1: SignedIn; loner: SignedIn }> {
  const acct = await createAccount("room-owner");
  const a1 = await machineInRoom("room-owner", ROOM_A);
  const a2 = await machineInRoom("room-owner", ROOM_A, "A2");
  const b1 = await machineInRoom("room-owner", ROOM_B);
  const loner = await signInOk(await introduceDevice(), "room-owner");
  expect((await beat(loner)).status).toBe(200);
  return { acct, a1, a2, b1, loner };
}

describe("room-scoped directory (migration 0013)", () => {
  it("two rooms in one account: each machine sees only its own room, itself included; a machine in no room sees an empty list and is invisible to the others", async () => {
    const { a1, a2, b1, loner } = await twoRoomsAndALoner();

    // Room A is the two machines that share it; room B is its one machine —
    // and none of the three lists has a row for the machine in no room.
    const roomA = [a1.installationId, a2.installationId].sort();
    expect(await listedIds(a1)).toEqual(roomA);
    expect(await listedIds(a2)).toEqual(roomA);
    expect(await listedIds(b1)).toEqual([b1.installationId]);

    // In no room: an empty list for itself.
    expect(await directoryRows(loner)).toEqual([]);

    // A row carries the room it was matched by, next to the contact fields
    // — and, since 0017, its app version and update order (none of either).
    expect((await directoryRows(a1)).find((row) => row.installationId === a2.installationId)).toEqual({
      installationId: a2.installationId,
      label: "A2",
      lastSeenAt: expect.any(String),
      signalingDeviceId: null,
      roomId: ROOM_A,
      chatPeerId: null,
      chatPeerProof: null,
      appVersion: null,
      updateOrder: null,
    });
  });

  it("a binding starts with no room: a machine that is bound again has none until its next heartbeat", async () => {
    const { acct, a1 } = await twoRoomsAndALoner();
    const roomOf = async () =>
      (await machinesOf(acct.cookie)).find((row) => row.installationId === a1.installationId)?.roomSuffix;
    expect(await roomOf()).toBe(ROOM_A.slice(-8));
    expect(
      await rig.store.bindMachineToAccount({
        userId: acct.userId,
        installationId: a1.installationId,
        label: "A1 again",
        now: rig.ctx.now(),
      }),
    ).toBe("created");
    expect((await rig.store.listAccountMachines(acct.userId)).find((m) => m.installationId === a1.installationId)?.roomId).toBeNull();
    expect(await roomOf()).toBeNull();
  });

  it("the website's machine list is not room-scoped: every machine of the account, each with its room's last eight characters — never the full id", async () => {
    const { acct, a1, a2, b1, loner } = await twoRoomsAndALoner();

    const rows = await machinesOf(acct.cookie);
    expect(rows).toHaveLength(4);
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ installationId: a1.installationId, status: "active", roomSuffix: ROOM_A.slice(-8) }),
        expect.objectContaining({ installationId: a2.installationId, status: "active", roomSuffix: ROOM_A.slice(-8) }),
        expect.objectContaining({ installationId: b1.installationId, status: "active", roomSuffix: ROOM_B.slice(-8) }),
        expect.objectContaining({ installationId: loner.installationId, status: "active", roomSuffix: null }),
      ]),
    );
    for (const row of rows) expect(row).not.toHaveProperty("roomId");
  });

  it("the directory follows the heartbeat: leaving a room empties the machine's own list and drops it from its room-mates' lists", async () => {
    const { a1, a2, b1 } = await twoRoomsAndALoner();

    // a2 leaves room A (roomId: null)...
    expect((await beat(a2, JSON.stringify({ roomId: null }))).status).toBe(200);
    expect(await directoryRows(a2)).toEqual([]);
    expect(await listedIds(a1)).toEqual([a1.installationId]);

    // ... and joins room B instead.
    expect((await beat(a2, JSON.stringify({ roomId: ROOM_B }))).status).toBe(200);
    const roomB = [a2.installationId, b1.installationId].sort();
    expect(await listedIds(a2)).toEqual(roomB);
    expect(await listedIds(b1)).toEqual(roomB);
    expect(await listedIds(a1)).toEqual([a1.installationId]);
  });

  it("a room id never crosses accounts: the scope is the caller's room inside the caller's account", async () => {
    const { a1, a2 } = await twoRoomsAndALoner();
    // Another account, the SAME room id.
    await createAccount("other-owner");
    const outsider = await machineInRoom("other-owner", ROOM_A);

    expect(await listedIds(a1)).toEqual([a1.installationId, a2.installationId].sort());
    expect(await listedIds(outsider)).toEqual([outsider.installationId]);
  });

  it("a revoked or unbound caller gets the same 404 unknown_machine — never an empty room list", async () => {
    const { acct, a1 } = await twoRoomsAndALoner();

    // Revoked from the dashboard while its device session is still live.
    expect(await rig.store.revokeAccountMachine(acct.userId, a1.installationId)).toBe(true);
    const revoked = await directory(a1);

    // Enrolled (it holds a device session) but never bound to an account.
    const unboundMachine = await enroll(rig);
    const unbound = await directoryRoute.GET(
      signedRequest(unboundMachine.keys, unboundMachine.installationId, unboundMachine.session, "/api/v1/account/directory", undefined, rig.ctx.now, {
        ip: nextIp(),
      }),
    );

    const revokedText = await revoked.text();
    expect(revoked.status).toBe(404);
    expect((JSON.parse(revokedText) as { error: { code: string } }).error.code).toBe("unknown_machine");
    expect(unbound.status).toBe(404);
    expect(await unbound.text()).toBe(revokedText);
  });
});
