// The browser's chat identity (lib/browser/identity.ts): the peer id is the
// portal's derivation (and so the Rust core's), and one identity belongs to
// one tab at a time — a Web Lock says which. The lock here is a stand-in
// with the Locks API's one rule (exclusive, `ifAvailable`: the second asker
// gets nothing while the first holds), driven by hand; the seed of the
// golden vector is [9u8; 32], the one modelswarm-identity's own test pins.

import { createPrivateKey, createPublicKey, sign as nodeSign, verify as nodeVerify } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  IDENTITY_LOCK_NAME,
  IDENTITY_STORAGE_KEY,
  acquireChatIdentity,
  identityFromSeed,
  type ChatIdentity,
  type IdentityAcquisition,
  type LockManagerLike,
} from "@/lib/browser/identity";
import { b64, publicKeyFromPeerId, publicKeyProtobuf, unb64, utf8 } from "@/lib/browser/protocol";

/** The Rust golden (modelswarm-identity installation.rs): seed [9u8; 32]. */
const NINE = "12D3KooWSrKnMZUcSxK8G7wmBbXdU8nFEfWGhLu6H8xjn8LmCSJb";
const SEED_OF_9 = new Uint8Array(32).fill(9);

const pkcs8Of = (seed: Uint8Array): Buffer =>
  Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(seed)]);
const spkiOf = (publicKey: Uint8Array): Buffer =>
  Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(publicKey)]);

function nodePublicOf(seed: Uint8Array): Uint8Array {
  const key = createPrivateKey({ key: pkcs8Of(seed), format: "der", type: "pkcs8" });
  return new Uint8Array(createPublicKey(key).export({ format: "der", type: "spki" }).subarray(-32));
}

function nodeVerifyWith(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean {
  const key = createPublicKey({ key: spkiOf(publicKey), format: "der", type: "spki" });
  return nodeVerify(null, Buffer.from(message), key, Buffer.from(signature));
}

class MapStorage {
  map = new Map<string, string>();
  failReads = false;
  failWrites = false;
  getItem(key: string): string | null {
    if (this.failReads) throw new Error("SecurityError: storage denied");
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    if (this.failWrites) throw new Error("QuotaExceededError");
    this.map.set(key, value);
  }
}

/** One browser profile's lock: held by one callback at a time. */
class FakeLocks implements LockManagerLike {
  held = false;
  asks = 0;
  names: string[] = [];
  constructor(private refuse = false) {}
  async request(
    name: string,
    _options: { mode: "exclusive"; ifAvailable: true },
    callback: (lock: { name: string; mode: string } | null) => Promise<void>,
  ): Promise<void> {
    this.asks++;
    this.names.push(name);
    if (this.refuse) throw new DOMException("The user agent does not support Web Locks", "NotSupportedError");
    if (this.held) {
      await callback(null);
      return;
    }
    this.held = true;
    try {
      await callback({ name, mode: "exclusive" });
    } finally {
      this.held = false;
    }
  }
}

/** A fixed "random" source: every 32 bytes it makes are the seed [9u8; 32]. */
const nineRandom = (length: number): Uint8Array => new Uint8Array(length).fill(9);

type Taken = Extract<IdentityAcquisition, { ok: true }>;

/** The acquisition, as the page reads a granted one — and it must be one. */
function granted(result: IdentityAcquisition): Taken {
  if (!result.ok) throw new Error(`not granted: ${result.reason}`);
  return result;
}

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe("browser chat identity", () => {
  it("derives the peer id of a seed as the portal and the Rust core do", () => {
    const identity = identityFromSeed(SEED_OF_9);
    expect(identity.peerId).toBe(NINE);
    expect(identity.publicKeyRawB64).toBe(b64(nodePublicOf(SEED_OF_9)));
    expect(unb64(identity.publicKeyB64)).toEqual(publicKeyProtobuf(nodePublicOf(SEED_OF_9)));
    expect(publicKeyFromPeerId(identity.peerId)).toEqual(nodePublicOf(SEED_OF_9));
    expect(() => identityFromSeed(new Uint8Array(31))).toThrow("32 bytes");
  });

  it("signs with the seed's key, as node:crypto verifies it", () => {
    const seed = new Uint8Array(32).fill(3);
    const identity = identityFromSeed(seed);
    const message = utf8("OH1-join-voucher-v1|room|guest|nonce");
    const signature = identity.sign(message);
    expect(signature.length).toBe(64);
    expect(nodeVerifyWith(nodePublicOf(seed), message, signature)).toBe(true);
    expect(nodeVerifyWith(nodePublicOf(seed), utf8("another message"), signature)).toBe(false);
    // And it is the very signature node:crypto makes for it.
    const key = createPrivateKey({ key: pkcs8Of(seed), format: "der", type: "pkcs8" });
    expect(signature).toEqual(new Uint8Array(nodeSign(null, Buffer.from(message), key)));
  });

  it("makes a fresh identity the first time and keeps it for the next one", async () => {
    const storage = new MapStorage();
    const locks = new FakeLocks();
    const first = granted(await acquireChatIdentity({ storage, locks, randomBytes: nineRandom }));
    expect(first.identity.peerId).toBe(NINE);
    expect(storage.map.get(IDENTITY_STORAGE_KEY)).toBe("09".repeat(32));
    // The seed is the only thing stored — never anything of the account.
    expect([...storage.map.keys()]).toEqual([IDENTITY_STORAGE_KEY]);
    expect(locks.names).toEqual([IDENTITY_LOCK_NAME]);
    first.release();
    await flush(); // the lock goes the moment the holder's callback returns

    // A later tab reads the same seed and is the same peer: nothing is made.
    let made = 0;
    const second = granted(
      await acquireChatIdentity({
        storage,
        locks,
        randomBytes: (n) => {
          made++;
          return new Uint8Array(n).fill(1);
        },
      }),
    );
    expect(second.identity.peerId).toBe(NINE);
    expect(made).toBe(0);
    second.release();
  });

  it("lets one tab use the identity at a time: the second is refused until the first lets go", async () => {
    const storage = new MapStorage();
    const locks = new FakeLocks();
    const first = granted(await acquireChatIdentity({ storage, locks, randomBytes: nineRandom }));
    expect(locks.held).toBe(true);
    // The second tab, while the first holds the lock: not available.
    const second = await acquireChatIdentity({ storage, locks, randomBytes: nineRandom });
    expect(second).toEqual({ ok: false, reason: "locked" });
    expect(locks.asks).toBe(2);
    // The first tab lets go — and only then is the identity free again.
    first.release();
    await flush();
    expect(locks.held).toBe(false);
    const third = granted(await acquireChatIdentity({ storage, locks, randomBytes: nineRandom }));
    expect(third.identity.peerId).toBe(NINE);
    third.release();
    // Releasing twice is harmless.
    first.release();
    await flush();
    expect(locks.held).toBe(false);
  });

  it("wipes the seed when the tab lets go", async () => {
    const storage = new MapStorage();
    const locks = new FakeLocks();
    const { identity, release } = granted(await acquireChatIdentity({ storage, locks, randomBytes: nineRandom }));
    const before = identity.sign(utf8("x"));
    release();
    const after = identity.sign(utf8("x"));
    expect(after).not.toEqual(before); // the zero seed's key: no longer this identity's
    await flush();
    expect(locks.held).toBe(false);
  });

  it("does not proceed where the Locks API is missing or fails", async () => {
    const storage = new MapStorage();
    expect(await acquireChatIdentity({ storage, locks: undefined, randomBytes: nineRandom })).toEqual({
      ok: false,
      reason: "unavailable",
    });
    const refusing = new FakeLocks(true);
    expect(await acquireChatIdentity({ storage, locks: refusing, randomBytes: nineRandom })).toEqual({
      ok: false,
      reason: "unavailable",
    });
    expect(storage.map.size).toBe(0); // no identity was made or stored for either
  });

  it("keeps the single-tab rule and gives an identity when storage cannot be written", async () => {
    const storage = new MapStorage();
    storage.failWrites = true;
    const locks = new FakeLocks();
    const taken = granted(await acquireChatIdentity({ storage, locks, randomBytes: nineRandom }));
    expect(taken.identity.peerId).toBe(NINE);
    expect(locks.held).toBe(true);
    const other = await acquireChatIdentity({ storage, locks, randomBytes: nineRandom });
    expect(other).toEqual({ ok: false, reason: "locked" });
    expect(storage.map.size).toBe(0);
    taken.release();
  });

  it("writes nothing over a storage it cannot read", async () => {
    const storage = new MapStorage();
    storage.map.set(IDENTITY_STORAGE_KEY, "07".repeat(32)); // a seed that IS there
    storage.failReads = true;
    const taken = granted(await acquireChatIdentity({ storage, locks: new FakeLocks(), randomBytes: nineRandom }));
    // This page got a fresh identity, but the stored one is untouched.
    expect(taken.identity.peerId).toBe(NINE);
    expect(storage.map.get(IDENTITY_STORAGE_KEY)).toBe("07".repeat(32));
    taken.release();
  });

  it("replaces a stored value that is not a seed", async () => {
    const storage = new MapStorage();
    for (const junk of ["", "not hex", "09".repeat(31), "09".repeat(33), "zz".repeat(32)]) {
      storage.map.set(IDENTITY_STORAGE_KEY, junk);
      const taken = granted(await acquireChatIdentity({ storage, locks: new FakeLocks(), randomBytes: nineRandom }));
      expect(taken.identity.peerId).toBe(NINE);
      expect(storage.map.get(IDENTITY_STORAGE_KEY)).toBe("09".repeat(32));
      taken.release();
    }
  });
});
