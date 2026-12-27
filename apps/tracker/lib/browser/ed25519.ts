// Ed25519 for the browser client, on @noble/ed25519 v2 — the Ed25519 the
// site already ships. v2 signs and verifies synchronously only once a
// SHA-512 is injected: here it is noble-hashes' own (the library the room
// protocol's SHA-256 and HKDF come from), set once and only when nothing has
// set one. In a Node process that loaded the server's lib/crypto.ts first,
// its node:crypto SHA-512 stays — either is SHA-512, and the signatures
// (the portal's Rust known-answer ones among them, tests/browser-protocol)
// prove the combination.

import * as ed from "@noble/ed25519";
import { sha512 } from "@noble/hashes/sha2.js";

if (!ed.etc.sha512Sync) {
  ed.etc.sha512Sync = (...messages: Uint8Array[]): Uint8Array => sha512(ed.etc.concatBytes(...messages));
}

/** The 32-byte public key of a 32-byte seed. */
export function ed25519PublicKey(seed: Uint8Array): Uint8Array {
  return ed.getPublicKey(seed);
}

/** The 64-byte signature of `seed`'s key over `message` (the message, not its hash). */
export function ed25519Sign(message: Uint8Array, seed: Uint8Array): Uint8Array {
  return ed.sign(message, seed);
}

/** Whether `signature` is `publicKey`'s over `message`. A malformed
 *  signature or key is not a signature: the library would throw on one, and
 *  every caller here verifies a stranger's bytes — so that is a plain
 *  "no", never an exception. Nothing else is caught. */
export function ed25519Verify(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): boolean {
  if (signature.length !== 64 || publicKey.length !== 32) return false;
  try {
    return ed.verify(signature, message, publicKey);
  } catch {
    return false;
  }
}
