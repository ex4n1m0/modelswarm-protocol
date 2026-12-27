// The website client against the known-answer vectors of onlyhumans-core
// (the Rust the computers run), made by the core's own test on 2026-12-27:
//
//   cargo test -p onlyhumans_core --test vectors -- --nocapture
//
// and kept beside this file as vectors-from-rust.txt. One "VECTOR name =
// value" line each; a pass says this code and the computers' agree on the
// identity a seed makes, the account's room, a direct-message room, the
// proof and voucher a Join carries, every shape an envelope takes (a
// computer's Ack included), a room key under delivery, a direct-message
// key under invitation, and a rotation into a second epoch.
//
// Two lines of the file are not fixed — a rotation frame and the frame
// after it are sealed with a random nonce — and are right to OPEN, which is
// what this does with them. The Ed25519 checked here where a signature is
// made is node:crypto's, never the module under test.
import { createPrivateKey, sign as nodeSign } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { accountRoom } from "@/lib/browser/account-key";
import { identityFromSeed } from "@/lib/browser/identity";
import {
  KIND,
  RoomCrypto,
  admissionProof,
  b64,
  dmRoomHex,
  hex,
  joinVoucherMessage,
  openRoomKey,
  parseEnvelope,
  unhex,
  unb64,
  utf8,
} from "@/lib/browser/protocol";

const file = join(dirname(fileURLToPath(import.meta.url)), "vectors-from-rust.txt");
const vectors = new Map<string, string>();
for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
  const match = /^VECTOR ([a-z0-9_]+) = (.*)$/.exec(line);
  if (match) vectors.set(match[1]!, match[2]!);
}
const vector = (name: string): string => {
  const value = vectors.get(name);
  if (value === undefined) throw new Error(`the Rust vectors hold no "${name}"`);
  return value;
};
const bytes = (name: string): Uint8Array => {
  const value = unhex(vector(name));
  if (!value) throw new Error(`vector "${name}" is not hex`);
  return value;
};
const json = <T = unknown>(name: string): T => JSON.parse(vector(name)) as T;

describe("the website client against the computers' own vectors", () => {
  const alice = identityFromSeed(bytes("seed_a_hex"));
  const bob = identityFromSeed(bytes("seed_b_hex"));

  it("makes the same identity out of a seed: peer id, protobuf key, raw key", () => {
    expect(alice.peerId).toBe(vector("peer_a"));
    expect(alice.publicKeyRawB64).toBe(vector("peer_a_public_key_raw_b64"));
    expect(alice.publicKeyB64).toBe(vector("peer_a_public_key_b64"));
    expect(bob.peerId).toBe(vector("peer_b"));
    expect(bob.publicKeyRawB64).toBe(vector("peer_b_public_key_raw_b64"));
    expect(bob.publicKeyB64).toBe(vector("peer_b_public_key_b64"));
  });

  it("derives the account's room as the computers do", async () => {
    const room = await accountRoom(bytes("account_key_hex"));
    expect(hex(room.effectiveGk)).toBe(vector("account_effective_gk_hex"));
    expect(room.roomHex).toBe(vector("account_room_hex"));
  });

  it("names a direct-message room by the pair, both ways alike", async () => {
    const { effectiveGk } = await accountRoom(bytes("account_key_hex"));
    expect(dmRoomHex(effectiveGk, alice.peerId, bob.peerId)).toBe(vector("dm_hex_a_b"));
    expect(dmRoomHex(effectiveGk, bob.peerId, alice.peerId)).toBe(vector("dm_hex_a_b"));
  });

  it("proves admission, and vouches a Join, byte for byte as the computers do", async () => {
    const { effectiveGk, roomHex } = await accountRoom(bytes("account_key_hex"));
    const nonce = bytes("join_nonce_hex");
    expect(b64(nonce)).toBe(vector("join_nonce_b64"));
    expect(b64(admissionProof(effectiveGk, alice.peerId, nonce))).toBe(vector("join_proof_b64"));

    const message = joinVoucherMessage(roomHex, alice.peerId, vector("join_nonce_b64"));
    expect(message).toEqual(utf8(vector("join_voucher_message")));
    // The voucher is the joiner's own key's signature over that message —
    // made here by node:crypto from the same seed, and by the site's code.
    const key = createPrivateKey({
      key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(bytes("seed_a_hex"))]),
      format: "der",
      type: "pkcs8",
    });
    expect(b64(new Uint8Array(nodeSign(null, Buffer.from(message), key)))).toBe(vector("join_voucher_sig_b64"));
    expect(b64(alice.sign(message))).toBe(vector("join_voucher_sig_b64"));
  });

  it("reads the Join the computers wrote, voucher and all — and one without a voucher", () => {
    const join = parseEnvelope(json("join_envelope_json"));
    expect(join).toEqual(json("join_envelope_json"));
    expect(join).toMatchObject({
      Join: {
        room_id_hex: vector("account_room_hex"),
        guest_id: vector("peer_a"),
        guest_nonce_b64: vector("join_nonce_b64"),
        guest_proof_b64: vector("join_proof_b64"),
        name: "alice (browser)",
        voucher: {
          device_pub_key_b64: vector("join_voucher_device_pub_key_b64"),
          sig_b64: vector("join_voucher_sig_b64"),
        },
      },
    });
    expect(parseEnvelope(json("join_envelope_json_no_voucher"))).toEqual(json("join_envelope_json_no_voucher"));
  });

  it.each([
    "envelope_members_json",
    "envelope_chat_json",
    "envelope_rotate_json",
    "envelope_clear_json",
    "envelope_leave_json",
    "envelope_error_json",
    "envelope_unknown_room_json",
    "envelope_key_delivery_json",
    "envelope_dm_invite_json",
  ])("reads %s as the computers wrote it", (name) => {
    expect(parseEnvelope(json(name))).toEqual(json(name));
  });

  it("reads a computer's Ack — the bare string serde writes — as the Ack it is", () => {
    expect(vector("envelope_ack_json")).toBe('"Ack"');
    expect(parseEnvelope(json("envelope_ack_json"))).toEqual({ Ack: null });
    // The three forms the computers read, and the one they do not.
    expect(vector("envelope_ack_bare_string_is_read")).toBe("true");
    expect(vector("envelope_ack_null_form_is_read")).toBe("true");
    expect(parseEnvelope({ Ack: null })).toEqual({ Ack: null });
    expect(vector("envelope_ack_empty_object_form_is_read")).toBe("false");
    expect(parseEnvelope({ Ack: {} })).toBeNull();
  });

  it("opens a room key delivered to it under the account's key — and not one delivered to another", async () => {
    const { effectiveGk } = await accountRoom(bytes("account_key_hex"));
    const delivered = parseEnvelope(json("envelope_key_delivery_json"));
    if (!delivered || !("KeyDelivery" in delivered)) throw new Error("not a key delivery");
    expect(delivered.KeyDelivery.members.map((member) => member.peer)).toEqual([alice.peerId, bob.peerId]);
    // The computers sealed this one for bob.
    const ct = unb64(delivered.KeyDelivery.key_ct_b64);
    const opened = openRoomKey(effectiveGk, bytes("account_room_hex"), delivered.KeyDelivery.epoch, bob.peerId, ct);
    expect(hex(opened)).toBe(vector("key_delivery_room_key_hex"));
    expect(() => openRoomKey(effectiveGk, bytes("account_room_hex"), delivered.KeyDelivery.epoch, alice.peerId, ct)).toThrow();
    expect(() => openRoomKey(effectiveGk, bytes("account_room_hex"), delivered.KeyDelivery.epoch + 1, bob.peerId, ct)).toThrow();
  });

  it("opens a direct-message key invited to it under the account's key — and not one invited to another", async () => {
    const { effectiveGk } = await accountRoom(bytes("account_key_hex"));
    const invited = parseEnvelope(json("envelope_dm_invite_json"));
    if (!invited || !("DmInvite" in invited)) throw new Error("not an invitation");
    expect(invited.DmInvite.room_id_hex).toBe(vector("dm_hex_a_b"));
    // Sealed for bob, as the computers do for the one they invite.
    const ct = unb64(invited.DmInvite.key_ct_b64);
    const opened = openRoomKey(effectiveGk, bytes("dm_hex_a_b"), 1, bob.peerId, ct);
    expect(hex(opened)).toBe(vector("dm_key_hex"));
    expect(() => openRoomKey(effectiveGk, bytes("dm_hex_a_b"), 1, alice.peerId, ct)).toThrow();
  });

  it("follows a rotation into a second epoch: the secret, then a frame of that epoch", () => {
    const room = bytes("account_room_hex");
    const first = new RoomCrypto(room, 1, bytes("key_delivery_room_key_hex"));
    const rotate = parseEnvelope(json("envelope_rotate_to_epoch_2_json"));
    if (!rotate || !("Rotate" in rotate)) throw new Error("not a rotation");
    expect(rotate.Rotate.frame).toMatchObject({ epoch: 1, sender: vector("rotation_frame_sender"), seq: Number(vector("rotation_frame_seq")) });
    const secret = JSON.parse(new TextDecoder().decode(first.open(rotate.Rotate.frame, KIND.rotate))) as {
      room_id_hex: string;
      next_epoch: number;
      next_key_b64: string;
    };
    expect(secret).toEqual(json("rotation_secret_json"));

    const second = new RoomCrypto(room, secret.next_epoch, unb64(secret.next_key_b64));
    // The computers' vector is the frame alone; a Chat envelope carries it.
    const chat = parseEnvelope({ Chat: { frame: json("epoch2_frame_json") } });
    if (!chat || !("Chat" in chat)) throw new Error("not a chat frame");
    expect(chat.Chat.frame.seq).toBe(Number(vector("epoch2_frame_seq")));
    const plaintext = second.open(chat.Chat.frame, KIND.chat);
    expect(plaintext.length).toBe(Number(vector("epoch2_plaintext_len")));
    expect(hex(plaintext)).toBe(vector("epoch2_plaintext_hex"));
  });
});
