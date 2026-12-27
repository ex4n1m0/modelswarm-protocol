// The account key and the account's room, derived in the browser as the
// app's Rust derives them (swarm.rs account_key_for, human_chat.rs
// ACCOUNT_ROOM_WORD / room_id_for_word) — pinned to the three fixed
// results measured on 2026-12-27, which the app's own Rust gives too.
// The password of the vector is a made-up one, published with its result
// on purpose: no real password or key is in this file.

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  ACCOUNT_KEY_ARGON2,
  ACCOUNT_KEY_VECTOR,
  ACCOUNT_ROOM_WORD,
  accountKey,
  accountRoom,
  accountSalt,
  wipe,
} from "@/lib/browser/account-key";
import { globalRoomHex } from "@/lib/browser/protocol";

const hex = (b: Uint8Array): string => Buffer.from(b).toString("hex");

describe("browser account key", () => {
  it("uses the product's own name in lower case as the one room word", () => {
    expect(ACCOUNT_ROOM_WORD).toBe("deeparzak");
    // Not the misspelling without the "p" — it would be another room.
    expect(ACCOUNT_ROOM_WORD).not.toBe("deearzak");
    expect(ACCOUNT_ROOM_WORD.length).toBe(9);
  });

  it("salts with SHA-256 of the prefix and the canonical user name", () => {
    const salt = accountSalt("fleetowner");
    expect(hex(salt)).toBe(createHash("sha256").update("DeepMulti-account-v1|fleetowner").digest("hex"));
    // The canonical name, not what was typed.
    expect(hex(accountSalt("FleetOwner"))).not.toBe(hex(salt));
  });

  it("gives the fixed key, effective key and room for the measured pair", async () => {
    const { password, userName } = ACCOUNT_KEY_VECTOR;
    const key = await accountKey(password, userName);
    expect(key.length).toBe(ACCOUNT_KEY_ARGON2.len);
    expect(hex(key)).toBe(ACCOUNT_KEY_VECTOR.keyHex);
    const room = await accountRoom(key);
    expect(hex(room.effectiveGk)).toBe(ACCOUNT_KEY_VECTOR.effectiveGkHex);
    expect(room.roomHex).toBe(ACCOUNT_KEY_VECTOR.roomHex);
    expect(globalRoomHex(room.effectiveGk)).toBe(ACCOUNT_KEY_VECTOR.roomHex);
  });

  it("gives another key for another password or another user name", async () => {
    const { password, userName } = ACCOUNT_KEY_VECTOR;
    expect(hex(await accountKey(password + "x", userName))).not.toBe(ACCOUNT_KEY_VECTOR.keyHex);
    expect(hex(await accountKey(password, userName + "2"))).not.toBe(ACCOUNT_KEY_VECTOR.keyHex);
    // The password is taken as typed: no trimming.
    expect(hex(await accountKey(` ${password} `, userName))).not.toBe(ACCOUNT_KEY_VECTOR.keyHex);
  });

  it("takes a password outside ASCII as its UTF-8", async () => {
    const key = await accountKey("mot-de-passe-éléphant-正确", "someone");
    expect(key).toHaveLength(32);
    expect(hex(key)).not.toBe(ACCOUNT_KEY_VECTOR.keyHex);
  });

  it("wipes a key in memory", async () => {
    const key = await accountKey(ACCOUNT_KEY_VECTOR.password, ACCOUNT_KEY_VECTOR.userName);
    wipe(key);
    expect([...key].every((byte) => byte === 0)).toBe(true);
  });
});
