// The remote page's clock for its node (app/remote/loop.ts) — the one
// legitimate timer of the repo — on a waiter that keeps every wait until the
// test fires it, and a real node on a fake clock: a round as often as the
// node says, at once when woken, never two rounds at once, and NO WAIT LEFT
// PENDING — not after stop(), not after a round that was under way when the
// loop stopped, and not once the node is done, even when it stopped in the
// middle of a round.

import { describe, expect, it } from "vitest";
import { startLoop, type Waiter } from "@/app/remote/loop";
import { panesFor } from "@/lib/browser/draw";
import { RemoteNode, type RemoteNodeDeps } from "@/lib/browser/node";
import type { BrowserSession, MachineInfo, SessionTransport } from "@/lib/browser/session";
import type { HubAnswer, HubTransport, MailItem } from "@/lib/browser/protocol";
import { utf8 } from "@/lib/browser/protocol";
import { identityFromSeed, type ChatIdentity } from "@/lib/browser/identity";

const T0 = Date.UTC(2026, 11, 27, 12, 0, 0);

/** The hub taking a request, as the real transport answers it. */
const TAKEN: HubAnswer = { status: 200, retryAfterMs: null };

/** The element at `i`, or the test stops here. */
function at<T>(list: readonly T[], index: number): T {
  const value = list[index];
  if (value === undefined) throw new Error(`no element ${index} (of ${list.length})`);
  return value;
}

/** A waiter that keeps its waits: nothing runs until the test fires one. */
function keptWaits(): { waiter: Waiter; waits: number[]; fire: () => void } {
  let next = 1;
  const pending = new Map<number, { ms: number; later: () => void }>();
  return {
    waiter: {
      after: (ms, later) => {
        const id = next++;
        pending.set(id, { ms, later });
        return id;
      },
      cancel: (handle) => {
        pending.delete(handle as number);
      },
    },
    get waits() {
      return [...pending.values()].map((wait) => wait.ms);
    },
    fire: () => {
      const first = pending.entries().next();
      if (first.done) throw new Error("no wait is pending");
      pending.delete(first.value[0]);
      first.value[1].later();
    },
  };
}

/** A gate the test opens when it will. */
function gate(): { opened: Promise<void>; open: () => void } {
  let open: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

/** A real node on a fake clock: no host is named, so its rounds register and
 *  drain, and read the session every thirty seconds. The account's answers
 *  carry this browser's registration (the page's start registered it before
 *  the node existed) — except where a test says otherwise — and the
 *  computers a test lists. */
function world(over: { session?: Partial<SessionTransport>; hub?: Partial<HubTransport>; machines?: MachineInfo[] } = {}): {
  node: RemoteNode;
  identity: ChatIdentity;
  /** The account's answer while all is well, with `changes` on top. */
  session: (changes?: Partial<BrowserSession>) => BrowserSession;
  advance: (ms: number) => void;
} {
  let now = T0;
  const identity = identityFromSeed(new Uint8Array(32).fill(3));
  const good: BrowserSession = {
    userName: "fleetowner",
    roomSuffix: null,
    browser: { peerId: identity.peerId, publicKeyB64: identity.publicKeyB64, name: "fleetowner (browser)", expiresAtMs: T0 + 86_400_000 },
    roomHost: null,
    machines: over.machines ?? [],
  };
  const session: SessionTransport = { fetch: async () => ({ status: 200, session: good }), register: async () => 200, ...over.session };
  const hub: HubTransport = { reg: async () => TAKEN, mailPush: async () => TAKEN, mailDrain: async () => ({ ...TAKEN, items: [] }), ...over.hub };
  const node = new RemoteNode({
    now: () => now,
    identity,
    accountRoom: { effectiveGk: new Uint8Array(32), roomHex: "00".repeat(16) },
    userName: "fleetowner",
    hub,
    session,
    sendBeacon: () => true,
    randomBytes: (length) => new Uint8Array(length),
    emit: () => undefined,
  } satisfies RemoteNodeDeps);
  node.adoptSession(good);
  return { node, identity, session: (changes) => ({ ...good, ...changes }), advance: (ms) => void (now += ms) };
}

/** Let what is under way settle — two rounds of a node on in-memory fakes are
 *  a few dozen microtasks; no timer and no clock is involved. */
const settled = async (): Promise<void> => {
  for (let i = 0; i < 500; i++) await Promise.resolve();
};

describe("the page's clock for the node", () => {
  it("one round, then one wait for as long as the node answered; the next round when it fires", async () => {
    const { node } = world();
    const waits = keptWaits();
    const loop = startLoop(node, waits.waiter, () => undefined);
    expect(loop.pending()).toBe(false);
    loop.wake();
    expect(loop.pending()).toBe(false); // nothing while the round is under way
    await settled();
    expect(loop.pending()).toBe(true);
    expect(waits.waits).toEqual([30_000]); // idle: the node's own answer
    waits.fire();
    await settled();
    expect(waits.waits).toEqual([30_000]);
  });

  it("woken while a round is under way: one more round the moment it ends — never two at once, and one wait, not two", async () => {
    const slow = gate();
    const regs: string[] = [];
    const { node } = world({
      hub: {
        reg: async () => {
          regs.push("reg");
          await slow.opened; // the hub takes its time
          return TAKEN;
        },
      },
    });
    const waits = keptWaits();
    const loop = startLoop(node, waits.waiter, () => undefined);
    loop.wake();
    loop.wake();
    loop.wake();
    await settled();
    expect(regs).toEqual(["reg"]); // one round, not three
    expect(loop.pending()).toBe(false);
    slow.open();
    await settled();
    expect(regs).toEqual(["reg"]); // the round that followed found nothing due
    expect(waits.waits).toHaveLength(1);
  });

  it("stop(): the pending wait is taken back, and a wake after it is nothing", async () => {
    const { node } = world();
    const waits = keptWaits();
    let waitsAsked = 0;
    const counting: Waiter = {
      after: (ms, later) => {
        waitsAsked++;
        return waits.waiter.after(ms, later);
      },
      cancel: (handle) => waits.waiter.cancel(handle),
    };
    const loop = startLoop(node, counting, () => undefined);
    loop.wake();
    await settled();
    expect(loop.pending()).toBe(true);
    loop.stop();
    expect(loop.pending()).toBe(false);
    expect(waits.waits).toEqual([]);
    loop.wake();
    await settled();
    expect(loop.pending()).toBe(false);
    expect(waitsAsked).toBe(1);
  });

  it("stop() while a round is under way: that round schedules nothing after it", async () => {
    const reading = gate();
    let reads = 0;
    const { node, session, advance } = world({
      session: {
        fetch: async () => {
          reads++;
          await reading.opened;
          return { status: 200, session: session() };
        },
      },
    });
    const waits = keptWaits();
    const loop = startLoop(node, waits.waiter, () => undefined);
    loop.wake();
    await settled();
    expect(reads).toBe(0); // the session adopted at the start is fresh for thirty seconds
    advance(30_000);
    waits.fire();
    await settled();
    expect(reads).toBe(1); // the next round reads it, and waits on the gate
    expect(loop.pending()).toBe(false);
    loop.stop();
    reading.open();
    await settled();
    expect(loop.pending()).toBe(false);
    expect(waits.waits).toEqual([]);
    loop.wake();
    await settled();
    expect(loop.pending()).toBe(false);
    expect(reads).toBe(1);
  });

  it("a node that halts IN THE MIDDLE of a round leaves no wait pending — and it is not the session that ended", async () => {
    let reads = 0;
    const { node, session, advance } = world({
      session: {
        fetch: async () => {
          reads++;
          // The account's word about the room changed under this browser: another room.
          const roomSuffix = reads === 1 ? "ffffffff" : null;
          return { status: 200, session: session({ roomSuffix }) };
        },
      },
    });
    const waits = keptWaits();
    let told = 0;
    const loop = startLoop(node, waits.waiter, () => void told++);
    loop.wake();
    await settled();
    expect(waits.waits).toEqual([30_000]);
    expect(node.read().cannotContinue).toBe(false);
    advance(30_000); // the session is read again in the next round
    waits.fire();
    await settled();
    expect(reads).toBe(1);
    expect(node.read().cannotContinue).toBe(true);
    expect(loop.pending()).toBe(false); // the node stopped during that round: nothing is left
    expect(waits.waits).toEqual([]);
    expect(told).toBe(0);
    loop.wake();
    await settled();
    expect(loop.pending()).toBe(false);
    expect(reads).toBe(1);
  });

  it("the account session gone (401): no wait pending, and the page is told — once", async () => {
    let reads = 0;
    const { node, advance } = world({
      session: {
        fetch: async () => {
          reads++;
          return { status: 401, session: null as BrowserSession | null };
        },
      },
    });
    const waits = keptWaits();
    let told = 0;
    const loop = startLoop(node, waits.waiter, () => void told++);
    loop.wake();
    await settled();
    advance(30_000);
    waits.fire();
    await settled();
    expect(reads).toBe(1);
    expect(node.read().signedOut).toBe(true);
    expect(loop.pending()).toBe(false);
    expect(waits.waits).toEqual([]);
    expect(told).toBe(1);
    loop.wake();
    await settled();
    expect(told).toBe(1);
    expect(loop.pending()).toBe(false);
  });

  it("the person's act wakes the clock: what they sent is mailed at ONCE — not at the next idle round", async () => {
    // Alpha: a listed computer with a proving chat identity — one whose id is
    // ABOVE this browser's, so the browser mints their conversation and its
    // word goes out at once (the core's "lower id mints"; rooms.rs `start_dm`).
    const mine = identityFromSeed(new Uint8Array(32).fill(3)).peerId;
    let alpha: ChatIdentity | null = null;
    for (let seed = 50; seed < 200 && alpha === null; seed++) {
      const candidate = identityFromSeed(new Uint8Array(32).fill(seed));
      if (candidate.peerId > mine) alpha = candidate;
    }
    if (!alpha) throw new Error("no seed whose id is above this browser's");
    const machine: MachineInfo = {
      installationId: "inst-alpha",
      label: "Alpha",
      online: true,
      chatPeerId: alpha.peerId,
      chatPeerProof: Buffer.from(alpha.sign(utf8("DeepMulti-chat-own-v1|inst-alpha"))).toString("base64"),
      appVersion: "0.21.0",
    };
    const mailed: MailItem[] = [];
    const { node, advance } = world({
      machines: [machine],
      hub: {
        mailPush: async (_peerId, _pubB64, _sign, items) => {
          mailed.push(...items);
          return TAKEN;
        },
      },
    });
    const waits = keptWaits();
    const loop = startLoop(node, waits.waiter, () => undefined);
    loop.wake();
    await settled();
    expect(mailed).toEqual([]); // nothing to mail
    expect(waits.waits).toEqual([30_000]); // idle: half a minute till the next round
    // The person picks Alpha: the page wakes the clock for it, and the conversation's opening goes out at once.
    node.pick("inst-alpha");
    loop.wake();
    await settled();
    expect(mailed.length).toBeGreaterThan(0);
    const opened = mailed.length;
    advance(4_000); // the sender's pace: one push every four seconds
    // The person writes: the pane choice hands the word to the node, and wakes the clock behind it.
    const panes = panesFor(node.read(), node, "inst-alpha", T0 + 4_000, () => loop.wake());
    expect(at(panes, 0).send("hello")).toEqual({ ok: true });
    await settled();
    // No wait was fired for it (the test fires none): the round ran on the wake.
    expect(mailed.length).toBeGreaterThan(opened);
    expect(mailed.every((item) => item.to === alpha.peerId)).toBe(true);
    expect(waits.waits).toHaveLength(1); // one clock, waiting again
  });
});
