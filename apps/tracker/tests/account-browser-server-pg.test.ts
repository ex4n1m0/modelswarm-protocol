// The browser identities against a REAL Postgres (DATABASE_URL; skipped
// otherwise) — migration 0018: PgStore's statements for a chat identity
// registered on a website session, step for step with what
// tests/account-browser-server.test.ts pins on the memory store. Written on
// the live session alone; one identity on one session, across accounts —
// kept by the partial unique index behind THREE plain statements (liveness,
// clear, set), with the race itself held for real here; read for a room's
// machines; the seen-stamp, written at most once a minute — counted here
// command by command; ended with the session row; and the columns' own
// bounds. Mirror of account-machine-updates-pg.test.ts — it makes fixture
// rows, so it is never pointed at production.
import { execSync } from "node:child_process";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { Client } from "pg";
import { PgStore, type AccountUserRecord } from "@/lib/store";
import { BROWSER_SEEN_STAMP_MS } from "@/lib/constants";
import { randomBytes } from "node:crypto";
import { databaseEnv } from "./database-env";

const dbUrl = process.env.DATABASE_URL;

/** Unique-per-run fixture ids so repeated runs never collide. */
const uid = () => randomBytes(16).toString("hex");
const pgName = (prefix = "pg-") => `${prefix}${uid().slice(0, 32 - prefix.length)}`;

function accountUser(): AccountUserRecord {
  return {
    userId: uid(),
    userName: pgName(),
    passwordHash: `scrypt$65536$8$1$${Buffer.from("salt").toString("base64")}$${Buffer.from("hash").toString("base64")}`,
    displayName: "Pg User",
    createdAt: 1_800_000_000_000,
  };
}

/** A libp2p Ed25519 peer id's shape: 52 base58 characters. */
const peer = (letter: string) => `12D3KooW${letter.repeat(44)}`;
/** A peer id no earlier run left behind. The race test needs a peer id that
 *  nothing committed holds: this file keeps its fixture rows, and on a
 *  database that ran before, the second registration would wait at its
 *  CLEAR — on the row of an earlier run — not at its set, where the test
 *  watches. Base58, the shape of a libp2p Ed25519 peer id. */
const peerUnique = () =>
  `12D3KooW${Array.from(randomBytes(44), (b) => "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"[b % 58]).join("")}`;
/** Room ids: what the app derives from the room word (32 lowercase hex). */
const ROOM_A = "a1".repeat(16);
const ROOM_B = "b2".repeat(16);
const DAY = 24 * 60 * 60 * 1000;
/** 0018's index: one website session per chat identity (security review F3). */
const INDEX_NAME = "user_sessions_chat_peer_id_uq";

describe.skipIf(!dbUrl)("Pg browser identities", () => {
  let store: PgStore;
  let nowMs: number;

  beforeAll(() => {
    // The CI postgres job migrates before tests; local runs may not have.
    execSync("npm run db:migrate", { env: databaseEnv(dbUrl), stdio: "pipe" });
    nowMs = 1_800_000_000_000;
    store = new PgStore(dbUrl!, () => nowMs);
  }, 60_000);

  async function user(): Promise<AccountUserRecord> {
    const rec = accountUser();
    await store.createAccountUser(rec);
    return rec;
  }

  /** A website session of `userId`, live for a fortnight from the store's clock. */
  async function session(userId: string, lifetime = 14 * DAY): Promise<string> {
    const token = `pg-web-${uid()}`;
    await store.createUserSession({ token, userId, createdAt: nowMs, expiresAt: nowMs + lifetime });
    return token;
  }

  /** A registration for `token`, as the route writes one: a public key of 48
   *  characters, a signature of 86, the proof signed at the store's clock. */
  const registration = (token: string, peerId: string, name = "Pg Browser", roomId = ROOM_A) => ({
    token,
    peerId,
    publicKeyB64: "K".repeat(48),
    name,
    roomId,
    proofAt: nowMs,
    proofSigB64: "S".repeat(86),
    now: nowMs,
  });

  const names = async (userId: string, roomId = ROOM_A) =>
    (await store.listAccountBrowsers(userId, roomId, nowMs)).map((b) => b.name);

  /** Every command PgStore sends is a pg Pool#query: counted here, and
   *  still run (a spy keeps the original). The caller restores it. */
  async function spyOnPoolQuery() {
    const pg = (await import("pg")).default;
    return vi.spyOn(pg.Pool.prototype, "query");
  }

  /** A connection of this test's own, outside the store's pool. */
  async function ownClient(): Promise<Client> {
    const pg = (await import("pg")).default;
    const client = new pg.Client({ connectionString: dbUrl! });
    await client.connect();
    return client;
  }

  /** Resolves once a backend is waiting for a transaction lock it was not
   *  granted — the raced registration's SET, held at the index by the
   *  transaction `from` keeps open. Asked of `from`, which reads pg_locks as
   *  they are, a bounded number of times: two hundred at most, fifty
   *  milliseconds apart. */
  async function waitingForATransactionLock(from: Client): Promise<void> {
    for (let tries = 0; tries < 200; tries += 1) {
      const seen = await from.query(
        `SELECT count(*)::int AS n
           FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
          WHERE NOT l.granted AND l.locktype = 'transactionid'
            AND a.query LIKE 'UPDATE user_sessions%' AND a.query LIKE '%RETURNING token%'`,
      );
      if ((seen.rows[0] as { n: number }).n > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error("the second registration never waited at the index");
  }

  it("an identity is written on the live session alone: read back whole, with the session's own expiry, and the session itself unchanged", async () => {
    const alice = await user();
    const token = await session(alice.userId);
    const before = await store.getUserSession(token);

    expect(await store.registerBrowserIdentity(registration(token, peer("a"), "Pg Browser"))).toBe("registered");

    expect(await store.browserIdentityOf(token, nowMs)).toEqual({
      peerId: peer("a"),
      publicKeyB64: "K".repeat(48),
      name: "Pg Browser",
      roomId: ROOM_A,
      proofAt: nowMs,
      proofSigB64: "S".repeat(86),
      seenAt: nowMs,
      expiresAt: before!.expiresAt,
    });
    // The session row is as it was: the same four fields, nothing riding on it.
    expect(await store.getUserSession(token)).toEqual(before);
    expect(Object.keys(before!).sort()).toEqual(["createdAt", "expiresAt", "token", "userId"]);
  });

  it("an identity sits on ONE session: a peer id registered again leaves every other session — the same account's, or another account's", async () => {
    const alice = await user();
    const bob = await user();
    const a1 = await session(alice.userId);
    const a2 = await session(alice.userId);
    const b1 = await session(bob.userId);

    expect(await store.registerBrowserIdentity(registration(a1, peer("x"), "Alice"))).toBe("registered");
    expect(await names(alice.userId)).toEqual(["Alice"]);

    // Another account's session takes the peer id: gone from Alice's, on Bob's.
    expect(await store.registerBrowserIdentity(registration(b1, peer("x"), "Bob"))).toBe("registered");
    expect(await store.browserIdentityOf(a1, nowMs)).toBeNull();
    expect(await names(alice.userId)).toEqual([]);
    expect(await names(bob.userId)).toEqual(["Bob"]);

    // The same account's other session: Bob's is gone, Alice's second one holds it.
    expect(await store.registerBrowserIdentity(registration(a2, peer("x"), "Alice again"))).toBe("registered");
    expect(await store.browserIdentityOf(b1, nowMs)).toBeNull();
    expect(await names(alice.userId)).toEqual(["Alice again"]);

    // A session holds one identity: registering another replaces it.
    expect(await store.registerBrowserIdentity(registration(a2, peer("y"), "Replaced", ROOM_B))).toBe("registered");
    expect(await names(alice.userId)).toEqual([]);
    expect(await store.browserIdentityOf(a2, nowMs)).toMatchObject({ peerId: peer("y"), roomId: ROOM_B, name: "Replaced" });
  });

  it("a session that is not live registers nothing and clears nothing", async () => {
    const alice = await user();
    const first = await session(alice.userId, 2 * DAY);
    nowMs += DAY;
    const holder = await session(alice.userId);
    expect(await store.registerBrowserIdentity(registration(holder, peer("z"), "Holder"))).toBe("registered");

    // Unknown.
    expect(await store.registerBrowserIdentity(registration(`pg-web-${uid()}`, peer("z")))).toBe("session_gone");

    // The first session, past its expiry (the holder's has a day to go):
    // refused, though it names the holder's peer id.
    nowMs += DAY + 1;
    expect(await store.registerBrowserIdentity(registration(first, peer("z"), "Late"))).toBe("session_gone");
    expect((await store.browserIdentityOf(holder, nowMs))?.name).toBe("Holder");
    expect(await names(alice.userId)).toEqual(["Holder"]);
  });

  it("the partial unique index keeps one session per peer id: another session's row cannot take it — 23505, by the index's name — and the same session's row can keep it", async () => {
    const alice = await user();
    const holder = await session(alice.userId);
    const other = await session(alice.userId);
    const bare = await session(alice.userId);
    expect(await store.registerBrowserIdentity(registration(holder, peer("i"), "Holder"))).toBe("registered");

    const byHand = await ownClient();
    try {
      // The index as the catalog keeps it: unique, on the peer id, over the
      // sessions that have one.
      const catalog = await byHand.query(`SELECT pg_get_indexdef($1::regclass) AS def`, [INDEX_NAME]);
      expect(catalog.rows[0].def).toMatch(
        new RegExp(
          `^CREATE UNIQUE INDEX ${INDEX_NAME} ON (\\w+\\.)?user_sessions USING btree \\(chat_peer_id\\) WHERE \\(chat_peer_id IS NOT NULL\\)$`,
        ),
      );

      // Another session's row takes the peer id: refused, and it is the
      // index that refuses.
      await expect(
        byHand.query(`UPDATE user_sessions SET chat_peer_id = $1 WHERE token = $2`, [peer("i"), other]),
      ).rejects.toMatchObject({ code: "23505", constraint: INDEX_NAME, table: "user_sessions" });

      // The holder's own row says it again: not refused — the route's plain
      // 200 on a re-registration rests on this.
      await byHand.query(`UPDATE user_sessions SET chat_peer_id = $1 WHERE token = $2`, [peer("i"), holder]);
      expect(await store.browserIdentityOf(other, nowMs)).toBeNull();

      // NULL is no peer id: a session without an identity duplicates nobody.
      await byHand.query(`UPDATE user_sessions SET chat_peer_id = NULL WHERE token = $1`, [bare]);
    } finally {
      await byHand.end();
    }
  });

  it("a registration is THREE commands, in this order — liveness, clear, set — and a session that is not live costs the first alone", async () => {
    const alice = await user();
    const holder = await session(alice.userId);
    const taker = await session(alice.userId);
    expect(await store.registerBrowserIdentity(registration(holder, peer("m"), "Holder"))).toBe("registered");

    const querySpy = await spyOnPoolQuery();
    try {
      querySpy.mockClear();
      expect(await store.registerBrowserIdentity(registration(taker, peer("m"), "Taker"))).toBe("registered");
      const sent = querySpy.mock.calls.map(([text]) => String(text));
      expect(sent).toHaveLength(3);
      // Liveness: a read, and nothing else.
      expect(sent[0]).toMatch(/^\s*SELECT 1 FROM user_sessions WHERE token = \$1 AND expires_at > \$2::timestamptz\s*$/);
      // The clear: the peer id off every OTHER session.
      expect(sent[1]).toMatch(/^\s*UPDATE user_sessions SET\s+chat_peer_id = NULL, /);
      expect(sent[1]).toMatch(/WHERE chat_peer_id = \$1::varchar AND token <> \$2\s*$/);
      // The set: liveness looked at again — and it answers whether a live
      // row was there to set the identity on.
      expect(sent[2]).toMatch(/WHERE token = \$2 AND expires_at > \$3::timestamptz\s+RETURNING token\s*$/);
      expect(await store.browserIdentityOf(holder, nowMs)).toBeNull();
      expect(await store.browserIdentityOf(taker, nowMs)).toMatchObject({ peerId: peer("m"), name: "Taker" });

      // A session that is not live: the liveness read alone, so nothing is
      // cleared — the taker keeps its identity.
      querySpy.mockClear();
      expect(await store.registerBrowserIdentity(registration(`pg-web-${uid()}`, peer("m"), "Nobody"))).toBe(
        "session_gone",
      );
      expect(querySpy.mock.calls).toHaveLength(1);
      expect(String(querySpy.mock.calls[0]![0])).toMatch(/^\s*SELECT 1 FROM user_sessions/);
      expect(await store.browserIdentityOf(taker, nowMs)).toMatchObject({ name: "Taker" });
    } finally {
      querySpy.mockRestore();
    }
  });

  it("a session that ends between the liveness read and the set: session_gone — the set finds no live row, and what the clear cleared stays cleared", async () => {
    const alice = await user();
    const holder = await session(alice.userId);
    const taker = await session(alice.userId);
    expect(await store.registerBrowserIdentity(registration(holder, peer("s"), "Holder"))).toBe("registered");

    // The store's own three statements — its text, its parameters, its
    // order, each committed before the next — on one connection of this
    // test (autocommit, as on the pool); before the third reaches the
    // database, the taker's session row is deleted.
    const byHand = await ownClient();
    const querySpy = await spyOnPoolQuery();
    let ended = false;
    try {
      querySpy.mockImplementation(
        ((text: string, params?: unknown[]) => {
          if (!ended && /RETURNING token/.test(text)) {
            ended = true;
            return byHand
              .query(`DELETE FROM user_sessions WHERE token = $1`, [taker])
              .then(() => byHand.query(text, params));
          }
          return byHand.query(text, params);
        }) as never,
      );
      expect(await store.registerBrowserIdentity(registration(taker, peer("s"), "Taker"))).toBe("session_gone");
      expect(ended).toBe(true);
    } finally {
      querySpy.mockRestore();
      await byHand.end();
    }
    // The clear ran, and stands: the holder no longer has the identity. The
    // taker has no session to hold it — it sits nowhere, until a browser
    // registers again.
    expect(await store.browserIdentityOf(holder, nowMs)).toBeNull();
    expect(await store.listAccountBrowsers(alice.userId, ROOM_A, nowMs)).toEqual([]);
  });

  it("the race itself: another session sets the same peer id between this registration's clear and its set — the index refuses the set, identity_taken, not written, not a throw", async () => {
    const alice = await user();
    const first = await session(alice.userId);
    const second = await session(alice.userId);
    // One peer id for both registrations, of this run alone.
    const taken = peerUnique();
    // The other session's registration, HELD at its last statement: the
    // store's own three, run on a connection of this test inside a
    // transaction that stays open — its row is set and its peer id is in the
    // index, none of it committed.
    const held = await ownClient();
    const querySpy = await spyOnPoolQuery();
    let spied = true;
    const unspy = () => {
      if (spied) querySpy.mockRestore();
      spied = false;
    };
    try {
      await held.query("BEGIN");
      querySpy.mockImplementation(((text: string, params?: unknown[]) => held.query(text, params)) as never);
      expect(await store.registerBrowserIdentity(registration(first, taken, "First"))).toBe("registered");
      unspy();

      // This one runs through the pool as ever: liveness, a clear that finds
      // nothing committed to clear, then its set — which reaches the index,
      // finds the other session's entry there, uncommitted, and waits.
      const raced = store.registerBrowserIdentity(registration(second, taken, "Second"));
      await waitingForATransactionLock(held);
      // Nothing of its set yet: it has not finished.
      expect(await store.browserIdentityOf(second, nowMs)).toBeNull();
      // The other session commits: the index keeps it, and refuses this set.
      await held.query("COMMIT");
      expect(await raced).toBe("identity_taken");
    } finally {
      unspy();
      await held.end();
    }
    // The first one stands, whole; the second wrote nothing...
    expect(await store.browserIdentityOf(first, nowMs)).toMatchObject({ peerId: taken, name: "First" });
    expect(await store.browserIdentityOf(second, nowMs)).toBeNull();
    // ...and registers again in its turn: registered — and the first one's
    // is gone.
    nowMs += 1000;
    expect(await store.registerBrowserIdentity(registration(second, taken, "Second"))).toBe("registered");
    expect(await store.browserIdentityOf(first, nowMs)).toBeNull();
    expect(await store.browserIdentityOf(second, nowMs)).toMatchObject({ peerId: taken, name: "Second" });
  }, 30_000);

  it("listAccountBrowsers: the user's live sessions registered for that room — the most recently seen first, then by session", async () => {
    const alice = await user();
    const bob = await user();
    const a1 = await session(alice.userId);
    const a2 = await session(alice.userId);
    const a3 = await session(alice.userId);
    const b1 = await session(bob.userId);

    // Three sessions of Alice's: two browsers for room A, one for room B.
    const firstAt = nowMs;
    expect(await store.registerBrowserIdentity(registration(a1, peer("m"), "One"))).toBe("registered");
    nowMs += 1000;
    expect(await store.registerBrowserIdentity(registration(a2, peer("n"), "Two"))).toBe("registered");
    nowMs += 1000;
    expect(await store.registerBrowserIdentity(registration(a3, peer("o"), "Three", ROOM_B))).toBe("registered");
    // Bob, in the same room id: another account's.
    expect(await store.registerBrowserIdentity(registration(b1, peer("p"), "Bob's"))).toBe("registered");

    const roomA = await store.listAccountBrowsers(alice.userId, ROOM_A, nowMs);
    expect(roomA.map((b) => b.name)).toEqual(["Two", "One"]);
    expect(roomA[1]).toEqual({
      peerId: peer("m"),
      publicKeyB64: "K".repeat(48),
      name: "One",
      roomId: ROOM_A,
      proofAt: firstAt,
      proofSigB64: "S".repeat(86),
      seenAt: firstAt,
      expiresAt: (await store.getUserSession(a1))!.expiresAt,
    });
    // Not this room, not this user, not a room nobody registered for.
    expect(await names(alice.userId, ROOM_B)).toEqual(["Three"]);
    expect(await names(bob.userId)).toEqual(["Bob's"]);
    expect(await names(alice.userId, "d4".repeat(16))).toEqual([]);

    // Seen at the same moment: by session, so both stores say one order.
    // (Both stamps are a minute old by then, so both reads do write.)
    nowMs += BROWSER_SEEN_STAMP_MS;
    await store.browserIdentityOf(a1, nowMs);
    await store.browserIdentityOf(a2, nowMs);
    const tied = await store.listAccountBrowsers(alice.userId, ROOM_A, nowMs);
    expect(tied.map((b) => (b.name === "One" ? a1 : a2))).toEqual([a1, a2].sort());
  });

  it("browserIdentityOf: null without an identity or past the session's expiry; the seen-stamp moves only once a minute", async () => {
    const carol = await user();
    const token = await session(carol.userId);
    expect(await store.browserIdentityOf(token, nowMs)).toBeNull();

    const at = nowMs;
    expect(await store.registerBrowserIdentity(registration(token, peer("q"), "Seen"))).toBe("registered");
    // Half a minute on: read, the stamp not a minute old — not written.
    nowMs += 30_000;
    expect(await store.browserIdentityOf(token, nowMs)).toMatchObject({ peerId: peer("q"), seenAt: at });
    // A minute old: moved...
    nowMs += 30_000;
    expect(await store.browserIdentityOf(token, nowMs)).toMatchObject({ peerId: peer("q"), seenAt: at + 60_000 });
    expect((await store.listAccountBrowsers(carol.userId, ROOM_A, nowMs))[0]?.seenAt).toBe(at + 60_000);
    // ...and not again the next instant.
    nowMs += 1;
    expect(await store.browserIdentityOf(token, nowMs)).toMatchObject({ peerId: peer("q"), seenAt: at + 60_000 });

    nowMs += 14 * DAY;
    expect(await store.browserIdentityOf(token, nowMs)).toBeNull();
  });

  it("writes chat_seen_at at most once a minute: two reads within a minute are one UPDATE on user_sessions", async () => {
    const frank = await user();
    const token = await session(frank.userId);
    const registeredAt = nowMs;
    await store.registerBrowserIdentity(registration(token, peer("w"), "Polled"));

    // Every command PgStore sends is counted here, and still run.
    const querySpy = await spyOnPoolQuery();
    const seenWrites = () =>
      querySpy.mock.calls.filter(([text]) => /^UPDATE user_sessions SET chat_seen_at/.test(String(text))).length;
    try {
      // The browser polls every half minute: a read, and a write only once
      // the stamp is a minute old — one write a minute.
      nowMs += 30_000;
      querySpy.mockClear();
      expect((await store.browserIdentityOf(token, nowMs))?.seenAt).toBe(registeredAt);
      expect(seenWrites()).toBe(0);

      nowMs += 30_000;
      querySpy.mockClear();
      expect((await store.browserIdentityOf(token, nowMs))?.seenAt).toBe(registeredAt + 60_000);
      expect(seenWrites()).toBe(1);

      nowMs += 30_000;
      querySpy.mockClear();
      expect((await store.browserIdentityOf(token, nowMs))?.seenAt).toBe(registeredAt + 60_000);
      expect(seenWrites()).toBe(0);

      nowMs += 30_000;
      querySpy.mockClear();
      expect((await store.browserIdentityOf(token, nowMs))?.seenAt).toBe(registeredAt + 120_000);
      expect(seenWrites()).toBe(1);
      // A read is one SELECT, and the one UPDATE when it is due: two commands at most for a poll.
      expect(querySpy.mock.calls).toHaveLength(2);
    } finally {
      querySpy.mockRestore();
    }
  });

  it("the identity ends with its session row — sign-out, sign out everywhere, a password reset — and by ageing", async () => {
    const alice = await user();
    const bob = await user();
    const a1 = await session(alice.userId);
    const a2 = await session(alice.userId);
    const b1 = await session(bob.userId);
    await store.registerBrowserIdentity(registration(a1, peer("r"), "A1"));
    await store.registerBrowserIdentity(registration(a2, peer("s"), "A2"));
    await store.registerBrowserIdentity(registration(b1, peer("t"), "B1"));
    expect((await names(alice.userId)).sort()).toEqual(["A1", "A2"]);

    // Sign-out: that session, and only it.
    await store.deleteUserSession(a1);
    expect(await store.browserIdentityOf(a1, nowMs)).toBeNull();
    expect(await names(alice.userId)).toEqual(["A2"]);

    // Sign out everywhere: every session of the account, and no other account's.
    await store.deleteAllUserSessions(alice.userId);
    expect(await names(alice.userId)).toEqual([]);
    expect(await names(bob.userId)).toEqual(["B1"]);

    // A password reset deletes every session of the user, as the route runs it.
    const dave = await user();
    const d1 = await session(dave.userId);
    await store.registerBrowserIdentity(registration(d1, peer("u"), "D1"));
    expect(await store.setAccountUserPassword(dave.userId, "scrypt$1$1$1$QQ$QQ", nowMs)).toBe(true);
    expect(await store.browserIdentityOf(d1, nowMs)).toBeNull();
    expect(await names(dave.userId)).toEqual([]);

    // By ageing: the row is still there, the registration is not.
    nowMs += 14 * DAY;
    expect(await store.getUserSession(b1)).not.toBeNull();
    expect(await store.browserIdentityOf(b1, nowMs)).toBeNull();
    expect(await names(bob.userId)).toEqual([]);
  });

  it("the columns refuse what does not fit them — the route's exact shapes are the first line, this is the second", async () => {
    const erin = await user();
    const token = await session(erin.userId);
    const fits = registration(token, peer("v"));

    await expect(store.registerBrowserIdentity({ ...fits, name: "n".repeat(33) })).rejects.toThrow();
    await expect(store.registerBrowserIdentity({ ...fits, proofSigB64: "S".repeat(89) })).rejects.toThrow();
    await expect(store.registerBrowserIdentity({ ...fits, publicKeyB64: "K".repeat(257) })).rejects.toThrow();
    await expect(store.registerBrowserIdentity({ ...fits, peerId: `${peer("v")}a` })).rejects.toThrow();
    await expect(store.registerBrowserIdentity({ ...fits, roomId: `${ROOM_A}0` })).rejects.toThrow();
    // Nothing of those landed: the session has no identity.
    expect(await store.browserIdentityOf(token, nowMs)).toBeNull();

    // What fits is kept as it came: 32 characters outside the Basic
    // Multilingual Plane are 64 UTF-16 units, and a varchar(32) column.
    const emoji = String.fromCodePoint(0x1f600).repeat(32);
    expect(await store.registerBrowserIdentity({ ...fits, name: emoji })).toBe("registered");
    expect((await store.browserIdentityOf(token, nowMs))?.name).toBe(emoji);
  });
});
