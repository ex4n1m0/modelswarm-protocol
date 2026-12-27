// A browser's chat identity for the account's room: an Ed25519 key whose
// libp2p peer id is the browser's address there, as the app's chat node has
// one (onlyhumans-core identity.rs). The peer id is derived exactly as the
// OnlyHumans web portal derives it (its `peerIdFromPublic`), so a computer
// reads a browser's id as it reads any member's.
//
// The seed (32 bytes) may persist in localStorage so a reload keeps the same
// identity — a computer that admitted this browser keeps knowing it. Only
// the seed: never the account key (lib/browser/account-key), which stays in
// memory.
//
// One tab at a time. Two tabs on one identity would drain one mailbox from
// two places (each drain takes everything queued, once) and seat the same
// peer id twice; a Web Lock (navigator.locks) makes the browser itself say
// which tab may use the identity. A tab that cannot take the lock does not
// proceed: the page says so (acquireChatIdentity answers `locked`, or
// `unavailable` where the Locks API is missing or fails — there the
// single-tab rule cannot be kept, so it is not assumed).

import { b64, hex, peerIdFromPublic, publicKeyProtobuf, unhex } from "./protocol";
import { ed25519PublicKey, ed25519Sign } from "./ed25519";

export interface ChatIdentity {
  readonly peerId: string;
  /** The libp2p PublicKey protobuf, URL-safe base64 — the form the hub's
   *  registration and the account's browser record take. */
  readonly publicKeyB64: string;
  /** The key's 32 raw bytes, URL-safe base64 — a join voucher's "device key"
   *  (rooms.rs JoinVoucher). */
  readonly publicKeyRawB64: string;
  /** The key's 64-byte signature over `message` (the message, not a hash). */
  sign(message: Uint8Array): Uint8Array;
}

/** The identity of a 32-byte seed. The seed is used in place and is the
 *  caller's to wipe (acquireChatIdentity does, when the tab lets go). */
export function identityFromSeed(seed: Uint8Array): ChatIdentity {
  if (seed.length !== 32) throw new Error("a chat identity seed is 32 bytes");
  const publicKey = ed25519PublicKey(seed);
  return {
    peerId: peerIdFromPublic(publicKey),
    publicKeyB64: b64(publicKeyProtobuf(publicKey)),
    publicKeyRawB64: b64(publicKey),
    sign: (message: Uint8Array): Uint8Array => ed25519Sign(message, seed),
  };
}

/** Where the seed persists, as 64 hex characters. */
export const IDENTITY_STORAGE_KEY = "msw.remote.chat-identity.v1";
export const IDENTITY_LOCK_NAME = "msw.remote.chat-identity";

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface LockLike {
  readonly name: string;
  readonly mode: string;
}

/** What navigator.locks is, as this module uses it (`request` with
 *  `ifAvailable`: the callback gets the lock, or null when another tab holds
 *  it, and the lock is held for as long as the callback's promise pends). */
export interface LockManagerLike {
  request(
    name: string,
    options: { mode: "exclusive"; ifAvailable: true },
    callback: (lock: LockLike | null) => Promise<void>,
  ): Promise<void>;
}

export type IdentityAcquisition =
  | { ok: true; identity: ChatIdentity; release: () => void }
  | { ok: false; reason: "locked" | "unavailable" };

const SEED_HEX = /^[0-9a-f]{64}$/;

/** Take the identity for this tab: the lock first, then the seed — read from
 *  storage, or made and stored when a readable storage holds none (a stored
 *  value that is not a seed is none). A storage that cannot be written still
 *  gives an identity — for this page only; the lock keeps the single-tab
 *  rule all the same. A storage that cannot be READ is not written either:
 *  a seed may be there, and replacing it would replace the identity. */
export async function acquireChatIdentity(deps: {
  storage: StorageLike;
  locks: LockManagerLike | undefined;
  randomBytes: (length: number) => Uint8Array;
}): Promise<IdentityAcquisition> {
  if (!deps.locks) return { ok: false, reason: "unavailable" };
  let granted: (got: boolean) => void = () => undefined;
  const gotIt = new Promise<boolean>((resolve) => {
    granted = resolve;
  });
  let letGo: () => void = () => undefined;
  const holding = new Promise<void>((resolve) => {
    letGo = resolve;
  });
  const request = deps.locks.request(IDENTITY_LOCK_NAME, { mode: "exclusive", ifAvailable: true }, async (lock) => {
    if (!lock) {
      granted(false);
      return;
    }
    granted(true);
    await holding;
  });
  // The request settles by itself only when the lock was NOT granted, or
  // when the API refused: that is the answer then. Once granted it pends
  // until `release`.
  const verdict = await Promise.race([gotIt, request.then(() => false, () => "unavailable" as const)]);
  if (verdict !== true) return { ok: false, reason: verdict === false ? "locked" : "unavailable" };

  let seed: Uint8Array;
  try {
    const stored = deps.storage.getItem(IDENTITY_STORAGE_KEY);
    const kept = stored !== null && SEED_HEX.test(stored) ? unhex(stored) : null;
    if (kept) {
      seed = kept;
    } else {
      seed = deps.randomBytes(32);
      try {
        deps.storage.setItem(IDENTITY_STORAGE_KEY, hex(seed));
      } catch {
        // Not persistable: this page's identity only.
      }
    }
  } catch {
    // Not readable: this page's identity only, and nothing is written over.
    seed = deps.randomBytes(32);
  }
  const mine = seed;
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    mine.fill(0);
    letGo();
  };
  // Should the browser end or fail the lock after granting it, the identity
  // is let go of: its seed is wiped, and a later signature is nobody's.
  void request.then(release, release);
  return { ok: true, identity: identityFromSeed(mine), release };
}
