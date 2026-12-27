// The account's key, made at sign-in from the password — the browser's
// counterpart of the app's `account_key_for` (apps/desktop src-tauri
// swarm.rs): Argon2id (64 MiB, t=3, p=1 — the cost class onlyhumans-core
// stretches a room word with) over a salt made from the account's CANONICAL
// user name, so every machine of the account derives the same key and
// nothing else can. The room is then the account's own: the fixed word
// ACCOUNT_ROOM_WORD stretched with this key (human_chat.rs room_id_for_word).
// The value for a (password, user name) pair must never change — a change
// would move every account's room; pinned in tests/browser-account-key.
//
// The key lives in MEMORY only: never in localStorage, sessionStorage, a
// cookie, a URL or a log. The page keeps it in a ref while the session
// runs and wipes it (lib/browser/account-key `wipe`) when the session ends.

import { sha256 } from "@noble/hashes/sha2.js";
import { argon2id } from "hash-wasm";
import { concat, effectiveGk, globalRoomHex, utf8 } from "./protocol";

/** The one room word there is (human_chat.rs `ACCOUNT_ROOM_WORD`) — the
 *  product's own name in lower case. FROZEN: like the derivation, it must
 *  never change, whatever the product is called later. */
export const ACCOUNT_ROOM_WORD = "deeparzak";

/** swarm.rs `account_key_for`'s parameters. */
export const ACCOUNT_KEY_ARGON2 = { m_kib: 65536, t: 3, p: 1, len: 32 } as const;

/** The salt of the account key: SHA-256("DeepMulti-account-v1|" | user name).
 *  `userName` is the canonical one — as the server returns it (lower case,
 *  trimmed — lib/schemas AccountUserName), never as it was typed. */
export function accountSalt(userName: string): Uint8Array {
  return sha256(concat(utf8("DeepMulti-account-v1|"), utf8(userName)));
}

/** The account's key of a password. The password is the UTF-8 of what the
 *  person typed — the very text the sign-in sent — and is not kept here. */
export async function accountKey(password: string, userName: string): Promise<Uint8Array> {
  return argon2id({
    password: utf8(password),
    salt: accountSalt(userName),
    parallelism: ACCOUNT_KEY_ARGON2.p,
    iterations: ACCOUNT_KEY_ARGON2.t,
    memorySize: ACCOUNT_KEY_ARGON2.m_kib,
    hashLength: ACCOUNT_KEY_ARGON2.len,
    outputType: "binary",
  });
}

export interface AccountRoom {
  /** The effective global key every room derivation reads (rooms.rs `effective_gk`). */
  effectiveGk: Uint8Array;
  /** The account's room id, 32 hex characters (rooms.rs `global_room_hex`). */
  roomHex: string;
}

/** The account's room, from the account key alone. Costs one Argon2id
 *  (64 MiB): once a session, off the input path. */
export async function accountRoom(key: Uint8Array): Promise<AccountRoom> {
  const gk = await effectiveGk(key, ACCOUNT_ROOM_WORD);
  return { effectiveGk: gk, roomHex: globalRoomHex(gk) };
}

/** Zeroes keys in memory — best effort (JavaScript gives no guarantee a
 *  string or a copied buffer is gone): called when a session ends. */
export function wipe(...keys: Uint8Array[]): void {
  for (const key of keys) key.fill(0);
}

/** The fixed vector the brief measured (2026-12-27): ("correct-horse-battery",
 *  "fleetowner") gives this key, and the room word gives this effective key
 *  and this room. The app's own Rust gives the same three. A made-up
 *  password, published here on purpose: it is what the test pins. */
export const ACCOUNT_KEY_VECTOR = {
  password: "correct-horse-battery",
  userName: "fleetowner",
  keyHex: "e62b8172cc6c15971169e4c823b8d72d0080bffb43d751fa26eeca5c3bd6bc1c",
  effectiveGkHex: "6c498d09b875315bdd0449b7c95b70aa2ed4903f16d8967560caee2b1a20ba0e",
  roomHex: "ad5e4088e5e287fafde30a58e9515097",
} as const;
