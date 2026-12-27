// The account server's store class against the store service itself.
//
// lib/hub-store.ts talks to the chat mailbox over HTTP in the Upstash REST
// protocol. Since 2026-12-27 what answers is the owner's own service
// (services/hub-store of this repository, on the owner's VM). This file runs
// the REAL class — UpstashHubStore, fetch and all, nothing mocked — against
// the REAL service over a socket, with a fake Redis behind it, and holds what
// comes back to what MemoryHubStore answers for the same steps. A change on
// one side that the other does not know (a command the service does not
// serve, a reply shape the class does not read) fails here, in CI, without
// the VM.
//
// Given HUB_STORE_LIVE_URL and HUB_STORE_LIVE_TOKEN, the second describe runs
// the same class against the deployed service — the proof that the machine
// serves what this code sends. It writes under dm1:verify:* only, and removes
// what it wrote.

import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import hubStoreService from "../../../services/hub-store/server.js";
import fakeRedisModule from "../../../services/hub-store/testing/fake-redis.js";
import {
  HUB_INBOX_MAX_PER_BOX,
  HUB_STORE_VARIABLES,
  HubNotConfiguredError,
  MemoryHubStore,
  UpstashHubStore,
  getHubStore,
  hubStoreEnv,
  setHubStore,
} from "@/lib/hub-store";
import type { HubMailItem, HubRegistration, HubRoomHost } from "@/lib/hub-schemas";

// A fetch replaced by one test must be the real fetch again for the next:
// the last test of this file talks to the deployed service over the internet.
afterEach(() => {
  vi.restoreAllMocks();
});

// The store is content-blind, so the records need no real signatures — only
// the shapes lib/hub-store.ts stores and returns verbatim.
const T0 = 1_760_000_000_000;
const SIG = "s".repeat(86);
const peerId = (tag: string, name: string) => `verify-${tag}-${name}`;
const ROOM_ID = "0123456789abcdef0123456789abcdef";

const registration = (peer: string, tag: string): HubRegistration => ({
  peer_id: peer,
  public_key_b64: `pk-${tag}`,
  addrs: Array.from({ length: 3 }, (_, i) => `/dns/relay${i}.deepflux.space/tcp/443/x-parity-ws/${tag}`),
  ts_ms: T0,
  sig_b64: SIG,
});
const roomRecord = (host: string, tag: string, roomId: string = ROOM_ID): HubRoomHost => ({
  room_id: roomId,
  host_peer_id: host,
  host_public_key_b64: `pk-${tag}`,
  ts_ms: T0,
  sig_b64: SIG,
});
const mailRecord = (from: string, to: string, sealed: string): HubMailItem => ({
  to,
  from,
  public_key_b64: `pk-${from}`,
  // The sealed envelope stays opaque to the store; this one holds what JSON
  // and a URL path both have to carry untouched.
  env_json: JSON.stringify({ sealed, note: 'prompt/completion-like text; "quotes" \\ / é ✓' }),
  ts_ms: T0,
  sig_b64: SIG,
});
const token = (c: string) => c.repeat(32);

type HubStore = Pick<MemoryHubStore, "getPeer" | "setPeer" | "getRoom" | "setRoom" | "appendInbox" | "drainInbox" | "presenceBeat" | "presenceLeave">;

/** Every method of the store interface, in steps a real room goes through. `pass(ms)` moves the store's clock. */
async function exercise(store: HubStore, pass: (ms: number) => void) {
  const out: Record<string, unknown> = {};
  const A = peerId("a", "main");
  const B = peerId("b", "main");
  const C = peerId("c", "main");
  const E = peerId("e", "main");
  const F = peerId("f", "main");
  const regA = registration(A, "A");

  // Records: absent, then verbatim.
  out.getAbsent = await store.getPeer(A);
  await store.setPeer(A, regA);
  out.getVerbatim = await store.getPeer(A);
  out.registrationEqual = JSON.stringify(out.getVerbatim) === JSON.stringify(regA);

  // The room election: the first host's record stands, a second NX loses.
  out.roomFirstHostWins = await store.setRoom(ROOM_ID, roomRecord(A, "A"), true);
  out.roomSecondHostLoses = await store.setRoom(ROOM_ID, roomRecord(B, "B"), true);
  out.roomIsFirstHost = (await store.getRoom(ROOM_ID))?.host_peer_id === A;
  out.roomOverwrite = await store.setRoom(ROOM_ID, roomRecord(B, "B"), false);
  out.roomIsSecondHost = (await store.getRoom(ROOM_ID))?.host_peer_id === B;

  // Mail: a mixed batch, drained destructively, each box once.
  const m1 = mailRecord(A, B, "one");
  const m2 = mailRecord(C, B, "two");
  const m3 = mailRecord(A, C, "three");
  await store.appendInbox([m1, m2, m3]);
  out.drainB = await store.drainInbox(B);
  out.drainBAgain = await store.drainInbox(B);
  out.drainC = await store.drainInbox(C);
  out.drainNobody = await store.drainInbox(peerId("nobody", "main"));
  out.mailVerbatim =
    JSON.stringify(out.drainB) === JSON.stringify([m1, m2]) && JSON.stringify(out.drainC) === JSON.stringify([m3]);

  // A box keeps only its last items.
  const many = Array.from({ length: HUB_INBOX_MAX_PER_BOX + 1 }, (_, i) => mailRecord(A, E, `item-${i}`));
  await store.appendInbox(many);
  const kept = await store.drainInbox(E);
  out.keptCount = kept.length;
  out.keptFirst = kept[0]?.env_json === many[1]?.env_json;
  out.keptLast = kept[kept.length - 1]?.env_json === many[many.length - 1]?.env_json;

  // Presence: a count of live tokens.
  out.onlineOne = await store.presenceBeat(token("a"));
  out.onlineTwo = await store.presenceBeat(token("b"));
  await store.presenceLeave(token("a"));
  out.onlineAfterLeave = await store.presenceBeat(token("b"));

  // 300 s on: records and presence are gone, a day's mail is not.
  await store.appendInbox([mailRecord(A, F, "tomorrow")]);
  pass(301_000);
  out.peerAfterTtl = await store.getPeer(A);
  out.roomAfterTtl = await store.getRoom(ROOM_ID);
  out.onlineAfterTtl = await store.presenceBeat(token("c"));
  out.mailBeforeItsTtl = await store.drainInbox(F);

  await store.appendInbox([mailRecord(A, F, "day-late")]);
  pass(86_400_000);
  out.mailAfterItsTtl = await store.drainInbox(F);
  return JSON.parse(JSON.stringify(out)) as Record<string, unknown>;
}

/** The answers the steps above must produce — written out once, so a wrong answer that two stores share is still caught. */
const EXPECTED: Record<string, unknown> = {
  getAbsent: null,
  getVerbatim: registration(peerId("a", "main"), "A"),
  registrationEqual: true,
  roomFirstHostWins: true,
  roomSecondHostLoses: false,
  roomIsFirstHost: true,
  roomOverwrite: true,
  roomIsSecondHost: true,
  drainB: [mailRecord(peerId("a", "main"), peerId("b", "main"), "one"), mailRecord(peerId("c", "main"), peerId("b", "main"), "two")],
  drainBAgain: [],
  drainC: [mailRecord(peerId("a", "main"), peerId("c", "main"), "three")],
  drainNobody: [],
  mailVerbatim: true,
  keptCount: HUB_INBOX_MAX_PER_BOX,
  keptFirst: true,
  keptLast: true,
  onlineOne: 1,
  onlineTwo: 2,
  onlineAfterLeave: 1,
  peerAfterTtl: null,
  roomAfterTtl: null,
  onlineAfterTtl: 1,
  mailBeforeItsTtl: [mailRecord(peerId("a", "main"), peerId("f", "main"), "tomorrow")],
  mailAfterItsTtl: [],
};

const TOKEN = "wire-test-token-0123456789abcdef0123456789abcdef";

describe("the account server's store against the store service, over a socket", () => {
  let fake: ReturnType<typeof fakeRedisModule.createFakeRedis>;
  let redis: InstanceType<typeof hubStoreService.RedisClient>;
  let service: ReturnType<typeof hubStoreService.createHubStoreServer>;
  let base: string;

  beforeAll(async () => {
    fake = fakeRedisModule.createFakeRedis({});
    const { port } = await fake.listen();
    redis = new hubStoreService.RedisClient({ host: "127.0.0.1", port });
    service = hubStoreService.createHubStoreServer({ redis, token: TOKEN });
    await new Promise<void>((resolve) => service.server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(service.server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await service.close();
    redis.close();
    await fake.close();
  });
  afterEach(() => {
    setHubStore(null);
  });

  it("answers the real store class exactly as the in-memory store does, through every method and both expiries", async () => {
    let now = T0;
    const clock = () => now;
    const memory = await exercise(new MemoryHubStore(clock), (ms) => {
      now += ms;
    });
    expect(memory).toEqual(EXPECTED);

    // Both ways a single command can travel: in the URL (the form the class
    // has always used) and as a body (the form it uses with this service).
    for (const form of ["path", "body"] as const) {
      now = T0;
      fake.keys.clear();
      const remote = await exercise(new UpstashHubStore(`${base}/`, TOKEN, clock, form), (ms) => {
        now += ms;
        fake.advance(ms);
      });
      expect(remote, form).toEqual(EXPECTED);
      expect(remote, form).toEqual(memory);
    }
  });

  it("carries a registration as long as the hub's schemas allow when it travels as a body", async () => {
    const peer = peerId("long", "x");
    const record: HubRegistration = {
      peer_id: peer,
      public_key_b64: "pk",
      addrs: Array.from({ length: 128 }, (_, i) => `/dns/relay${i}.example/tcp/443/x-parity-ws/${"x".repeat(1024)}`.slice(0, 1024)),
      ts_ms: T0,
      sig_b64: SIG,
    };
    expect(JSON.stringify(record).length).toBeGreaterThan(128 * 1024);
    const store = new UpstashHubStore(base, TOKEN, Date.now, "body");
    await store.setPeer(peer, record);
    expect(await store.getPeer(peer)).toEqual(record);
  });

  it("carries the Authorization header the service requires, and nothing works without it", async () => {
    const peer = peerId("auth", "x");
    const good = new UpstashHubStore(base, TOKEN);
    expect(await good.getPeer(peer)).toBeNull();
    for (const form of ["path", "body"] as const) {
      const wrong = new UpstashHubStore(base, `${TOKEN}x`, Date.now, form);
      await expect(wrong.getPeer(peer), form).rejects.toThrow(/upstash get 401/);
      await expect(wrong.setPeer(peer, registration(peer, "x")), form).rejects.toThrow(/upstash set 401/);
      await expect(wrong.drainInbox(peer), form).rejects.toThrow(/upstash pipe 401/);
    }
  });

  it("empties a box with ONE command for the owner's store, and with the two it always used for Upstash", async () => {
    const A = peerId("forms", "a");
    const m1 = mailRecord(A, A, "m1");
    const m2 = mailRecord(A, A, "m2");
    for (const form of ["path", "body"] as const) {
      const spy = vi.spyOn(globalThis, "fetch"); // the real fetch still runs; this only records
      const store = new UpstashHubStore(base, TOKEN, Date.now, form);
      await store.appendInbox([m1, m2]);
      expect(await store.drainInbox(A), form).toEqual([m1, m2]);
      expect(await store.drainInbox(A), form).toEqual([]);
      const pipelines = spy.mock.calls
        .filter(([url]) => String(url).endsWith("/pipeline"))
        .map(([, init]) => JSON.parse(String((init as RequestInit).body)) as string[][]);
      spy.mockRestore();
      expect(pipelines[0][0][0], form).toBe("rpush");
      if (form === "body") {
        expect(pipelines[1], form).toEqual([["lmpop", "1", `dm1:inbox:${A}`, "LEFT", "COUNT", "32"]]);
      } else {
        expect(pipelines[1], form).toEqual([
          ["lrange", `dm1:inbox:${A}`, "0", "-1"],
          ["del", `dm1:inbox:${A}`],
        ]);
      }
    }
  });

  it("throws when the store answers a pipeline with an error in it, instead of believing a write", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        new Response(JSON.stringify([{ result: 1 }, { error: "OOM command not allowed when used memory > 'maxmemory'." }]), {
          status: 200,
        }),
    );
    const A = peerId("oom", "a");
    for (const form of ["path", "body"] as const) {
      const store = new UpstashHubStore(base, TOKEN, Date.now, form);
      await expect(store.appendInbox([mailRecord(A, A, "m")]), form).rejects.toThrow(/upstash pipe: expire failed: OOM/);
      await expect(store.presenceBeat(token("a")), form).rejects.toThrow(/upstash pipe: expire failed: OOM/);
      await expect(store.drainInbox(A), form).rejects.toThrow(/upstash pipe: .+ failed: OOM/);
    }
  });

  it("in the URL form, a peer id with +, %, # or ? in it is stored under and read from the same key", async () => {
    const odd = 'verify-odd-a+b%23c?d#e';
    const record = registration(odd, "odd");
    for (const form of ["path", "body"] as const) {
      const store = new UpstashHubStore(base, TOKEN, Date.now, form);
      await store.setPeer(odd, record);
      expect(await store.getPeer(odd), form).toEqual(record);
      expect(await store.getPeer("verify-odd-a b%23c?d#e"), form).toBeNull();
    }
  });

  it("serves the one-command drain the class may move to, in the shape that code reads", async () => {
    const key = `dm1:inbox:${peerId("lmpop", "x")}`;
    const pipe = (commands: string[][]) =>
      fetch(`${base}/pipeline`, {
        method: "POST",
        headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify(commands),
      }).then(async (r) => (await r.json()) as Array<{ result?: unknown; error?: string }>);

    expect((await pipe([["lmpop", "1", key, "LEFT", "COUNT", "32"]]))[0]).toEqual({ result: null });
    const items = ['{"sealed":"a"}', '{"sealed":"b"}', '{"sealed":"c"}'];
    await pipe(items.map((item) => ["rpush", key, item]));
    const popped = await pipe([["lmpop", "1", key, "LEFT", "COUNT", "32"]]);
    expect(popped[0]).toEqual({ result: [key, items] });
    expect((await pipe([["lmpop", "1", key, "LEFT", "COUNT", "32"]]))[0]).toEqual({ result: null });
    await pipe([["del", key]]);
  });

  it("getHubStore uses the service the new pair of variables names", async () => {
    process.env.DM1_HUB_STORE_URL = `${base}/`;
    process.env.DM1_HUB_STORE_TOKEN = TOKEN;
    try {
      setHubStore(null);
      const store = getHubStore();
      expect(store).toBeInstanceOf(UpstashHubStore);
      expect(await store.getPeer(peerId("factory", "x"))).toBeNull();
    } finally {
      delete process.env.DM1_HUB_STORE_URL;
      delete process.env.DM1_HUB_STORE_TOKEN;
    }
  });
});

describe("which store the variables name", () => {
  const OWN = { DM1_HUB_STORE_URL: "https://own.example/", DM1_HUB_STORE_TOKEN: "own-token" };
  const UPSTASH = { DM1_UPSTASH_REDIS_REST_URL: "https://upstash.example/", DM1_UPSTASH_REDIS_REST_TOKEN: "upstash-token" };

  it("the owner's own pair first, then Upstash, then nothing", () => {
    expect(hubStoreEnv({ ...OWN, ...UPSTASH })).toEqual({ url: OWN.DM1_HUB_STORE_URL, token: OWN.DM1_HUB_STORE_TOKEN, form: "body" });
    expect(hubStoreEnv(UPSTASH)).toEqual({ url: UPSTASH.DM1_UPSTASH_REDIS_REST_URL, token: UPSTASH.DM1_UPSTASH_REDIS_REST_TOKEN, form: "path" });
    expect(hubStoreEnv({})).toBeNull();
    expect(hubStoreEnv({ DM1_HUB_STORE_URL: "https://own.example/" })).toBeNull();
    expect(hubStoreEnv({ DM1_HUB_STORE_TOKEN: "own-token" })).toBeNull();
  });

  it("a half-set pair names nothing — one store's address is never sent another store's token", () => {
    // The Upstash token with the own address set, and the own token with Upstash's: neither pair is whole, so nothing is.
    expect(hubStoreEnv({ DM1_HUB_STORE_URL: OWN.DM1_HUB_STORE_URL, ...UPSTASH })).toEqual({
      url: UPSTASH.DM1_UPSTASH_REDIS_REST_URL,
      token: UPSTASH.DM1_UPSTASH_REDIS_REST_TOKEN,
      form: "path",
    });
    expect(hubStoreEnv({ DM1_HUB_STORE_TOKEN: OWN.DM1_HUB_STORE_TOKEN, DM1_UPSTASH_REDIS_REST_URL: UPSTASH.DM1_UPSTASH_REDIS_REST_URL })).toBeNull();
  });

  it("an injected store wins over the variables; without any pair the routes fail closed", () => {
    const names = HUB_STORE_VARIABLES.flat();
    const saved = names.map((name) => [name, process.env[name]] as const);
    names.forEach((name) => delete process.env[name]);
    try {
      setHubStore(null);
      expect(() => getHubStore()).toThrow(HubNotConfiguredError);
      process.env.DM1_HUB_STORE_URL = OWN.DM1_HUB_STORE_URL;
      process.env.DM1_HUB_STORE_TOKEN = OWN.DM1_HUB_STORE_TOKEN;
      setHubStore(null);
      expect(getHubStore()).toBeInstanceOf(UpstashHubStore);
      setHubStore(new MemoryHubStore());
      expect(getHubStore()).toBeInstanceOf(MemoryHubStore);
    } finally {
      setHubStore(null);
      for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it("the two pairs are the only variables read, in that order", () => {
    expect(HUB_STORE_VARIABLES).toEqual([
      ["DM1_HUB_STORE_URL", "DM1_HUB_STORE_TOKEN", "body"],
      ["DM1_UPSTASH_REDIS_REST_URL", "DM1_UPSTASH_REDIS_REST_TOKEN", "path"],
    ]);
  });

  it("the class sends what it is given: a store that answers 503 makes the class throw", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("down", { status: 503 }));
    const store = new UpstashHubStore("https://own.example/", "own-token");
    await expect(store.getPeer("x")).rejects.toThrow(/upstash get 503: down/);
  });
});

const LIVE_URL = process.env.HUB_STORE_LIVE_URL ?? "";
const LIVE_TOKEN = process.env.HUB_STORE_LIVE_TOKEN ?? "";

// Against the deployed service. Only the steps that need no clock: the
// class's TTLs are constants of minutes and a day. Everything it writes sits
// under a tag of its own and is removed at the end.
describe.runIf(LIVE_URL && LIVE_TOKEN)("the account server's store against the DEPLOYED service", () => {
  // Every step is a round trip over the internet, and one of them waits out an expiry.
  it("round-trips records, mail and presence, and serves LMPOP and expiry", { timeout: 60_000 }, async () => {
    const tag = randomBytes(8).toString("hex");
    const A = peerId(tag, "a");
    const B = peerId(tag, "b");
    const roomId = randomBytes(16).toString("hex");
    const presence = token(tag.slice(0, 1));
    // The body form: the one the account server uses with this service.
    const store = new UpstashHubStore(LIVE_URL, LIVE_TOKEN, Date.now, "body");
    const pipe = (commands: string[][]) =>
      fetch(`${LIVE_URL.replace(/\/$/, "")}/pipeline`, {
        method: "POST",
        headers: { Authorization: `Bearer ${LIVE_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify(commands),
      }).then(async (r) => {
        if (!r.ok) throw new Error(`pipeline ${r.status}: ${await r.text()}`);
        return (await r.json()) as Array<{ result?: unknown; error?: string }>;
      });
    const step = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
      try {
        return await run();
      } catch (err) {
        throw new Error(`${name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    };
    const keys = [
      `dm1:peer:${A}`,
      `dm1:peer:${B}`,
      `dm1:peer:${peerId(tag, "brief")}`,
      `dm1:room:${roomId}`,
      `dm1:inbox:${B}`,
      `dm1:inbox:${peerId(tag, "lmpop")}`,
    ];

    try {
      const regA = registration(A, tag);
      expect(await step("getPeer absent", () => store.getPeer(A))).toBeNull();
      await step("setPeer", () => store.setPeer(A, regA));
      expect(await step("getPeer", () => store.getPeer(A))).toEqual(regA);
      expect(await step("setRoom nx", () => store.setRoom(roomId, roomRecord(A, tag, roomId), true))).toBe(true);
      expect(await step("setRoom nx again", () => store.setRoom(roomId, roomRecord(B, tag, roomId), true))).toBe(false);
      const m1 = mailRecord(A, B, `${tag}-one`);
      const m2 = mailRecord(A, B, `${tag}-two`);
      await step("appendInbox", () => store.appendInbox([m1, m2]));
      expect(await step("drainInbox", () => store.drainInbox(B))).toEqual([m1, m2]);
      expect(await step("drainInbox again", () => store.drainInbox(B))).toEqual([]);
      expect(await step("presenceBeat", () => store.presenceBeat(presence))).toBeGreaterThanOrEqual(1);
      await step("presenceLeave", () => store.presenceLeave(presence));

      const box = `dm1:inbox:${peerId(tag, "lmpop")}`;
      await step("rpush", () => pipe([["rpush", box, '{"sealed":"x"}'], ["rpush", box, '{"sealed":"y"}']]));
      expect((await step("lmpop", () => pipe([["lmpop", "1", box, "LEFT", "COUNT", "32"]])))[0]).toEqual({
        result: [box, ['{"sealed":"x"}', '{"sealed":"y"}']],
      });
      expect((await step("lmpop empty", () => pipe([["lmpop", "1", box, "LEFT", "COUNT", "32"]])))[0]).toEqual({ result: null });

      // Two seconds, not one: each request is a round trip over the internet.
      // The value is JSON, as every record the class stores is — it parses what it reads.
      const brief = peerId(tag, "brief");
      expect(await step("set brief", () => pipe([["set", `dm1:peer:${brief}`, '{"v":"x"}', "EX", "2"]]))).toEqual([{ result: "OK" }]);
      expect(await step("getPeer brief", () => store.getPeer(brief))).toEqual({ v: "x" });
      await new Promise((resolve) => setTimeout(resolve, 2300));
      expect(await step("getPeer expired", () => store.getPeer(brief))).toBeNull();
    } finally {
      await pipe(keys.map((key) => ["del", key])).catch(() => {});
    }
  });
});
