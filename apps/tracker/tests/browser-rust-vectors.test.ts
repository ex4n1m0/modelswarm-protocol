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
// key under invitation, and a rotation into a second epoch — and, second,
// on the wires the two share besides the room: the proof a browser
// registers with, and the hub's own (a registration, a mailbox item and a
// drain: canonical, signature, body and path).
//
// Two lines of the file are not fixed — a rotation frame and the frame
// after it are sealed with a random nonce — and are right to OPEN, which is
// what this does with them. The Ed25519 checked here where a signature is
// made is node:crypto's, never the module under test.
import { createPrivateKey, createPublicKey, sign as nodeSign, verify as nodeVerify } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { accountRoom } from "@/lib/browser/account-key";
import { identityFromSeed } from "@/lib/browser/identity";
import { browserOwnMessage } from "@/lib/browser/session";
import {
  Hub,
  KIND,
  RoomCrypto,
  admissionProof,
  b64,
  dmRoomHex,
  drainCanonical,
  hex,
  isPeerId,
  joinVoucherMessage,
  leaveMailItem,
  mailCanonical,
  openRoomKey,
  parseEnvelope,
  parseMailItems,
  regCanonical,
  unhex,
  unb64,
  utf8,
  verifyMailItem,
  type Signer,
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
/** A canonical as text, to be compared with its vector's line. */
const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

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

describe("the browser's own proof and the hub's wire, as the computers write them", () => {
  const alice = identityFromSeed(bytes("seed_a_hex"));
  const bob = identityFromSeed(bytes("seed_b_hex"));
  const TS = Number(vector("ts_ms"));
  const signer: Signer = alice;

  /** A fetch that writes down what the hub was asked and answers 200. */
  function asked(): { calls: { path: string; method: string; body: unknown }[]; hub: Hub } {
    const calls: { path: string; method: string; body: unknown }[] = [];
    const fetchImpl = async (input: string, init?: RequestInit) => {
      calls.push({ path: input, method: init?.method ?? "GET", body: typeof init?.body === "string" ? JSON.parse(init.body) : null });
      return new Response(JSON.stringify({ items: [] }), { status: 200, headers: { "content-type": "application/json" } });
    };
    return { calls, hub: new Hub("", fetchImpl, () => TS) };
  }

  it("registers with the proof a computer checks: the message and its signature, byte for byte", () => {
    // The computers' room host here is alice's own identity.
    expect(vector("room_host_peer_id")).toBe(vector("peer_a"));
    const message = browserOwnMessage(alice.peerId, vector("account_room_hex"), TS);
    expect(text(message)).toBe(vector("browser_own_message"));
    expect(b64(alice.sign(message))).toBe(vector("browser_own_sig_b64"));
    // node:crypto's verdict on the computers' own signature — not the module's.
    const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(unb64(alice.publicKeyRawB64))]);
    const key = createPublicKey({ key: spki, format: "der", type: "spki" });
    expect(nodeVerify(null, Buffer.from(message), key, Buffer.from(unb64(vector("browser_own_sig_b64"))))).toBe(true);
    expect(alice.publicKeyRawB64).toBe(vector("peer_a_public_key_raw_b64"));
    expect(vector("room_host_public_key_b64")).toBe(vector("peer_a_public_key_b64"));
  });

  it("signs a mailbox item over the computers' canonical — and reads and verifies the computer's own item", () => {
    const to = vector("peer_b");
    const envJson = vector("mail_env_json");
    expect(text(mailCanonical(alice.peerId, to, TS, envJson))).toBe(vector("mail_canonical"));
    const item = leaveMailItem(signer, to, vector("account_room_hex"), TS);
    expect(item).toEqual(json("mail_item_json"));
    expect(item.sig_b64).toBe(vector("mail_sig_b64"));
    // A computer's item, as a drain hands it back: read in the hub's shape and verified here.
    expect(verifyMailItem(json("mail_item_json"))).toBe(vector("peer_a"));
    expect(parseMailItems({ items: [json("mail_item_json")] })).toEqual([json("mail_item_json")]);
    // One item in an answer that is not the hub's shape is no answer.
    expect(parseMailItems([json("mail_item_json")])).toEqual([]);
  });

  it("asks the hub as the computers do — a registration, a push and a drain: method, path, body and signature", async () => {
    const { calls, hub } = asked();
    expect(text(regCanonical(alice.peerId, alice.publicKeyB64, [], TS))).toBe(vector("reg_canonical"));
    expect((await hub.reg(alice.peerId, alice.publicKeyB64, alice.sign)).status).toBe(200);
    expect(calls[0]).toMatchObject({ path: "/api/hub/reg", method: "PUT", body: json("reg_body_json") });
    expect(json<{ sig_b64: string }>("reg_body_json").sig_b64).toBe(vector("reg_sig_b64"));
    // An address list is joined with commas, on both sides (a browser sends none).
    expect(
      text(regCanonical(alice.peerId, alice.publicKeyB64, ["/ip4/203.0.113.7/udp/443/quic-v1", "/ip4/203.0.113.7/tcp/443"], TS)),
    ).toBe(vector("reg_canonical_two_addrs"));

    const item = leaveMailItem(signer, vector("peer_b"), vector("account_room_hex"), TS);
    expect((await hub.mailPush(alice.peerId, alice.publicKeyB64, alice.sign, [item])).status).toBe(200);
    expect(calls[1]).toMatchObject({ path: "/api/hub/inbox", method: "POST", body: json("mail_push_body_json") });

    expect(await hub.mailDrain(alice.peerId, alice.sign)).toEqual({ status: 200, retryAfterMs: null, items: [] });
    expect(calls[2]).toMatchObject({ method: "GET" });
    expect(calls[2]?.path).toBe(vector("drain_path_and_query"));
    expect(text(drainCanonical(alice.peerId, TS))).toBe(vector("drain_canonical"));
    expect(calls).toHaveLength(3);
  });

  it("takes every peer id the computers print for one", () => {
    for (const name of ["peer_a", "peer_b", "room_host_peer_id"]) expect(isPeerId(vector(name)), name).toBe(true);
    // The room's record the computers write names the same host and key the site hands out.
    expect(json<{ host_peer_id: string; host_public_key_b64: string }>("room_record_body_json")).toMatchObject({
      host_peer_id: vector("room_host_peer_id"),
      host_public_key_b64: vector("room_host_public_key_b64"),
    });
  });
});
