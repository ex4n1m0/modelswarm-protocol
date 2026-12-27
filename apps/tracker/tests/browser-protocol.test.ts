// The browser client's room-protocol port (lib/browser/protocol.ts) against
// the Rust core's own known-answer vectors. The vectors are the output of
// onlyhumans-core's `core/examples/kat.rs` (kept as kat.json beside the
// OnlyHumans web portal, which its kat-test.ts checks the same way), copied
// here as literals so this suite needs nothing outside the repository. A
// pass says this code and the Rust core agree byte for byte on: the room
// word stretch, the room id, admission proofs, peer ids, key delivery (both
// directions — its nonce is derived, so the Rust ciphertext is the only
// right answer), sealed frames and mailbox signatures.
//
// The Ed25519 here is the site's @noble/ed25519 (the portal uses
// @noble/curves); where a signature is made to be checked, it is made with
// node:crypto — never with the module under test (tests/hub.test.ts' rule).

import { createPrivateKey, createPublicKey, sign as nodeSign, verify as nodeVerify } from "node:crypto";
import { describe, expect, it } from "vitest";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import {
  DM_FRAME_MAX_B64,
  HUB_INBOX_BATCH_MAX,
  Hub,
  KIND,
  MAIL_ITEM_MAX_JSON,
  MAIL_ITEMS_MAX,
  RETRY_AFTER_MAX_MS,
  RoomCrypto,
  SiteClock,
  admissionProof,
  b64,
  buildJoin,
  dmRoomHex,
  drainCanonical,
  effectiveGk,
  envelopeKind,
  globalRoomHex,
  isPeerId,
  isRoomHex,
  joinVoucherMessage,
  mailCanonical,
  mailItem,
  openRoomKey,
  parseEnvelope,
  parseMailItems,
  peerIdFromPublic,
  publicKeyFromPeerId,
  publicKeyProtobuf,
  regCanonical,
  sanitizeName,
  sealRoomKey,
  u64le,
  unb64,
  unb64Exact,
  unhex,
  unStdB64,
  utf8,
  verifyMailItem,
} from "@/lib/browser/protocol";
import { ed25519PublicKey, ed25519Sign, ed25519Verify } from "@/lib/browser/ed25519";

// ---------------------------------------------------- kat.json (verbatim)

const KAT = {
  admission_proof_hex: "4c0c703ecb695cfc531a4b8eebbc7b3283e0b57b69eae104cb4f33b20ed8d92c",
  argon2: { len: 32, m_kib: 65536, p: 1, t: 3 },
  chat_plaintext: "hello from rust",
  earth_gk_hex: "a7772354ba5664ac672a83137a1751f24bd07f4f85f9e1fbbd7d6c2fc655dd8d",
  gk_hex: "4544e3ed1c48e35f25260764a6c067b1667d098cb28d35a093e4fb70ac090ff0",
  key_ct_b64: "i2xtAuJD8n-taolaC0COV9tK6E9kzjyOwAMD_qqOowXzyjE76bYu6WFO65UwQ86J",
  key_ct_epoch: 1,
  mail_msg:
    'OH1-mail-v1|12D3KooWRY1NBdfrXxw1kZ1dMNL12jvoKXQAfRZiQGDWv1aXQFRr|recipient|1700000000001|{"Ack":{}}',
  mail_sig_b64: "zI3YRXClEmpDqk7EUqrLoo4mfGWux5ypMoCyNE5KYkSwmN_bL8N0DSVh2UY8SNMJTBUw9JAAwAslNo2X9VTyBA",
  peer_id: "12D3KooWRY1NBdfrXxw1kZ1dMNL12jvoKXQAfRZiQGDWv1aXQFRr",
  proof_nonce_hex: "43d85b9ad9a82a7ed896c0e9e17817db",
  public_key_b64: "CAESIOmKLRXxUCU2teCAfkSYOzyFJM52FaeZRmoffTkWrW4x",
  room_hex: "594c1adef834af0a1d3c5e8190f5cc6b",
  room_key_hex: "e36ed52f49947288606bd676d4732530e9a63a080008665559cde768920fc334",
  sealed: {
    ct_b64:
      "vWaj-_JSThEJKz-JgnQoFsljCgS0FntzofSYx4QuuzJ8ILKGEpubyuHCJdw0vbA4ipPzYszfJCIWEbsG5llNF1ixby-ZWU7M_a60Gmz-2VrBjfxmH509hVf6maCWyOEiQL4z4unSQvNp32Lg442288WL7J0FFYEG3U7cVhvfGL7psq3g-c3MP8rhhIn1j-nm",
    epoch: 1,
    nonce_b64: "uMpelCId9duZyfrR1OCZfB6K0tcdf1um",
    room_id_hex: "594c1adef834af0a1d3c5e8190f5cc6b",
    sender: "12D3KooWRY1NBdfrXxw1kZ1dMNL12jvoKXQAfRZiQGDWv1aXQFRr",
    seq: 1700000000000,
  },
  secret_gk_hex: "b9a08843e47ffe6f8230bede9afcb70ad3b4908bd9f0e5c0a0099d9aca3a4aa0",
};

const GK = unhex(KAT.gk_hex)!;

/** Ed25519 through node:crypto, independent of the module under test. */
function nodeSignWith(seed: Uint8Array, message: Uint8Array): Uint8Array {
  const pkcs8 = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(seed)]);
  const key = createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" });
  return new Uint8Array(nodeSign(null, Buffer.from(message), key));
}

function nodeVerifyWith(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean {
  const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(publicKey)]);
  const key = createPublicKey({ key: spki, format: "der", type: "spki" });
  return nodeVerify(null, Buffer.from(message), key, Buffer.from(signature));
}

describe("browser protocol: base64, hex, integers", () => {
  it("reads and writes the core's URL-safe base64 exactly (crypto.rs base64)", () => {
    // Checked against node's own encoder of the same alphabet, length by length.
    for (const length of [0, 1, 2, 3, 15, 16, 24, 31, 32, 36, 64]) {
      const bytes = Uint8Array.from({ length }, (_, i) => (i * 37 + 11) & 0xff);
      const text = Buffer.from(bytes).toString("base64url");
      expect(b64(bytes)).toBe(text);
      expect(unb64(text)).toEqual(bytes);
    }
    expect(b64(unhex(KAT.room_key_hex)!)).toBe(Buffer.from(unhex(KAT.room_key_hex)!).toString("base64url"));
    expect(() => unb64("AB=C")).toThrow("invalid base64 character");
    expect(() => unb64("AB+C")).toThrow("invalid base64 character");
  });

  it("unb64Exact reads only that many bytes, only in the length b64 writes them", () => {
    expect(unb64Exact("AQIDBA", 4)).toEqual(Uint8Array.of(1, 2, 3, 4));
    expect(unb64Exact("AQIDBA", 3)).toBeNull();
    // A stray character the core's reader would turn into a fourth byte.
    expect(unb64Exact("AQIDB", 4)).toBeNull();
    expect(unb64Exact("AQIDBAQ", 4)).toBeNull();
    // The URL-safe alphabet has "-" and "_", never "+" and "/" (node's
    // own decoder of that alphabet is the oracle).
    expect(unb64Exact("____", 3)).toEqual(new Uint8Array(Buffer.from("____", "base64url")));
    expect(unb64Exact("----", 3)).toEqual(new Uint8Array(Buffer.from("----", "base64url")));
    expect(unb64Exact("////", 3)).toBeNull();
    expect(unb64Exact("not base64!", 4)).toBeNull();
    // A signature is 64 bytes: 86 characters.
    expect(unb64Exact(KAT.mail_sig_b64, 64)!.length).toBe(64);
    expect(KAT.mail_sig_b64.length).toBe(86);
  });

  it("unStdB64 takes the standard padded alphabet only", () => {
    for (const length of [1, 2, 3, 31, 32, 63, 64, 65]) {
      const raw = Uint8Array.from({ length }, (_, i) => (i * 7 + 3) & 0xff);
      const std = Buffer.from(raw).toString("base64");
      expect(unStdB64(std)).toEqual(raw);
      // The same bytes without their padding are not a whole text of it.
      if (std.includes("=")) expect(unStdB64(std.replace(/=+$/, ""))).toBeNull();
      // Where the URL-safe spelling of the same bytes differs (its "-" or
      // "_", or its missing padding), it is not this alphabet's text.
      const url = Buffer.from(raw).toString("base64url");
      if (url !== std) expect(unStdB64(url)).toBeNull();
    }
    const proof = Buffer.from(new Uint8Array(64).fill(7)).toString("base64"); // 88 chars, ends "=="
    expect(proof.length).toBe(88);
    expect(unStdB64(proof)!.length).toBe(64);
    // A '+' or a '/' in the text: decoded, not refused.
    const plus = Buffer.from([0xfb, 0xef]).toString("base64");
    expect(plus).toContain("+");
    expect(unStdB64(plus)).toEqual(Uint8Array.of(0xfb, 0xef));
    expect(unStdB64(plus.replace("+", "-"))).toBeNull(); // URL-safe is not this alphabet
    expect(unStdB64("AB=C")).toBeNull();
    expect(unStdB64("A===")).toBeNull();
    expect(unStdB64("AB==")).toEqual(Uint8Array.of(0));
    expect(unStdB64("")).toEqual(new Uint8Array(0));
  });

  it("u64le writes little-endian bytes and refuses what has none", () => {
    expect(u64le(0)).toEqual(new Uint8Array(8));
    // node's own writer of the same integer (the KAT mailbox timestamp).
    const le = Buffer.alloc(8);
    le.writeBigUInt64LE(1700000000001n);
    expect(u64le(1700000000001)).toEqual(new Uint8Array(le));
    expect(() => u64le(-1)).toThrow();
    expect(() => u64le(1.5)).toThrow();
    expect(() => u64le(2 ** 53)).toThrow();
  });

  it("unhex and isRoomHex are strict", () => {
    expect(unhex("00ff")).toEqual(Uint8Array.of(0, 255));
    expect(unhex("00F")).toBeNull();
    expect(unhex("00g0")).toBeNull();
    expect(unhex("")).toEqual(new Uint8Array(0));
    expect(isRoomHex(KAT.room_hex)).toBe(true);
    expect(isRoomHex(KAT.room_hex.toUpperCase())).toBe(false);
    expect(isRoomHex(KAT.room_hex.slice(1))).toBe(false);
  });
});

describe("browser protocol: Rust known-answer vectors (kat.json)", () => {
  it("stretches a room word as rooms.rs effective_gk does (Argon2id 64 MiB, t=3, p=1)", async () => {
    const earth = await effectiveGk(GK, "earth");
    expect(Buffer.from(earth).toString("hex")).toBe(KAT.earth_gk_hex);
    // "Secret" folds to lowercase before it is stretched.
    const secret = await effectiveGk(GK, "Secret");
    expect(Buffer.from(secret).toString("hex")).toBe(KAT.secret_gk_hex);
    expect(Buffer.from(await effectiveGk(GK, " secret ")).toString("hex")).toBe(KAT.secret_gk_hex);
  });

  it("derives the room id as rooms.rs global_room_hex does", async () => {
    const earth = await effectiveGk(GK, "earth");
    expect(globalRoomHex(earth)).toBe(KAT.room_hex);
  });

  it("makes the admission proof of crypto.rs admission_proof", async () => {
    const earth = await effectiveGk(GK, "earth");
    const proof = admissionProof(earth, KAT.peer_id, unhex(KAT.proof_nonce_hex)!);
    expect(Buffer.from(proof).toString("hex")).toBe(KAT.admission_proof_hex);
  });

  it("derives the libp2p peer id of a public key (the portal's peerIdFromPublic)", () => {
    const raw = unb64Exact(KAT.public_key_b64, 36)!.subarray(4);
    expect(peerIdFromPublic(raw)).toBe(KAT.peer_id);
    expect(publicKeyProtobuf(raw)).toEqual(unb64(KAT.public_key_b64));
  });

  it("opens a room key the Rust core sealed (crypto.rs seal_room_key)", async () => {
    const earth = await effectiveGk(GK, "earth");
    const room = unhex(KAT.room_hex)!;
    const key = openRoomKey(earth, room, KAT.key_ct_epoch, KAT.peer_id, unb64(KAT.key_ct_b64));
    expect(Buffer.from(key).toString("hex")).toBe(KAT.room_key_hex);
  });

  it("seals a room key to the very bytes the Rust core sealed", async () => {
    const earth = await effectiveGk(GK, "earth");
    const room = unhex(KAT.room_hex)!;
    const ct = sealRoomKey(earth, room, KAT.key_ct_epoch, KAT.peer_id, unhex(KAT.room_key_hex)!);
    // The delivery nonce is derived, not random: one right ciphertext.
    expect(b64(ct)).toBe(KAT.key_ct_b64);
  });

  it("binds a key delivery to its epoch and its recipient", async () => {
    const earth = await effectiveGk(GK, "earth");
    const room = unhex(KAT.room_hex)!;
    const ct = unb64(KAT.key_ct_b64);
    expect(() => openRoomKey(earth, room, KAT.key_ct_epoch + 1, KAT.peer_id, ct)).toThrow();
    expect(() => openRoomKey(earth, room, KAT.key_ct_epoch, "12D3KooWSomeoneElse", ct)).toThrow();
    const other = unhex(KAT.room_hex.slice(0, 30) + "ff")!;
    expect(() => openRoomKey(earth, other, KAT.key_ct_epoch, KAT.peer_id, ct)).toThrow();
    const stranger = await effectiveGk(GK, "mars");
    expect(() => openRoomKey(stranger, room, KAT.key_ct_epoch, KAT.peer_id, ct)).toThrow();
  });

  it("opens a chat frame the Rust core sealed", async () => {
    const room = new RoomCrypto(unhex(KAT.room_hex)!, 1, unhex(KAT.room_key_hex)!);
    expect(new TextDecoder().decode(room.open(KAT.sealed, KIND.chat))).toBe(KAT.chat_plaintext);
  });

  it("verifies a mailbox signature the Rust core made", () => {
    const raw = unb64Exact(KAT.public_key_b64, 36)!.subarray(4);
    expect(ed25519Verify(unb64(KAT.mail_sig_b64), utf8(KAT.mail_msg), raw)).toBe(true);
    // Not for another message, not under another key.
    expect(ed25519Verify(unb64(KAT.mail_sig_b64), utf8("OH1-mail-v1|x"), raw)).toBe(false);
    expect(ed25519Verify(unb64(KAT.mail_sig_b64), utf8(KAT.mail_msg), new Uint8Array(32).fill(1))).toBe(false);
    expect(ed25519Verify(new Uint8Array(63), utf8(KAT.mail_msg), raw)).toBe(false);
    // And through the item reader: the KAT message is exactly mailCanonical.
    const from = verifyMailItem({
      to: "recipient",
      from: KAT.peer_id,
      public_key_b64: KAT.public_key_b64,
      env_json: '{"Ack":{}}',
      ts_ms: 1700000000001,
      sig_b64: KAT.mail_sig_b64,
    });
    expect(from).toBe(KAT.peer_id);
  });
});

describe("browser protocol: sealed frames", () => {
  const room = () => new RoomCrypto(unhex(KAT.room_hex)!, 1, unhex(KAT.room_key_hex)!);

  it("seals and opens a round trip for every kind, hiding the body's length in its bucket", () => {
    const rc = room();
    const kinds = [KIND.chat, KIND.members, KIND.rotate, KIND.clear];
    for (const kind of kinds) {
      const frame = rc.seal("peer-a", 7, kind, utf8("hello onlyhumans"));
      expect(frame).toMatchObject({ room_id_hex: KAT.room_hex, epoch: 1, sender: "peer-a", seq: 7 });
      expect(new TextDecoder().decode(rc.open(frame, kind))).toBe("hello onlyhumans");
      // A frame is its own kind: presented as another, it does not open.
      for (const other of kinds) {
        if (other !== kind) expect(() => rc.open(frame, other)).toThrow();
      }
    }
    const short = rc.seal("a", 1, KIND.chat, utf8("k"));
    const long = rc.seal("a", 2, KIND.chat, new Uint8Array(100));
    const big = rc.seal("a", 3, KIND.chat, new Uint8Array(400));
    expect(short.ct_b64.length).toBe(long.ct_b64.length); // one bucket (128)
    expect(big.ct_b64.length).toBeGreaterThan(long.ct_b64.length); // the next (512)
    expect(rc.open(long, KIND.chat)).toEqual(new Uint8Array(100));
    expect(rc.open(big, KIND.chat)).toEqual(new Uint8Array(400));
    // Past the buckets, the length rounds up to a multiple of 16384 (plus
    // the 16 authentication bytes).
    const huge = rc.seal("a", 4, KIND.chat, new Uint8Array(20_000));
    expect(unb64(huge.ct_b64).length).toBe(2 * 16384 + 16);
    expect(rc.open(huge, KIND.chat).length).toBe(20_000);
  });

  it("refuses a frame of another room, epoch, sender name, kind or key", () => {
    const rc = room();
    const frame = rc.seal("peer-a", 1, KIND.chat, utf8("hi back"));
    expect(() => rc.open({ ...frame, room_id_hex: "00".repeat(16) }, KIND.chat)).toThrow("different room");
    expect(() => rc.open({ ...frame, epoch: 2 }, KIND.chat)).toThrow("frame epoch 2");
    expect(() => rc.open(frame, KIND.rotate)).toThrow(); // a chat frame is not a rotation
    expect(() => new RoomCrypto(rc.roomId, 1, new Uint8Array(32).fill(9)).open(frame, KIND.chat)).toThrow();
    expect(() => rc.open({ ...frame, ct_b64: b64(unb64(frame.ct_b64).map((b, i) => (i === 3 ? b ^ 1 : b))) }, KIND.chat)).toThrow();
    // A header that is not the shape the AAD needs.
    expect(() => rc.open({ ...frame, seq: "1" as unknown as number }, KIND.chat)).toThrow("bad frame header");
    expect(() => rc.open({ ...frame, seq: -1 }, KIND.chat)).toThrow("bad frame header");
    expect(() => rc.open({ ...frame, seq: 1.5 }, KIND.chat)).toThrow("bad frame header");
    expect(() => rc.open({ ...frame, sender: "" }, KIND.chat)).toThrow("bad frame header");
    expect(() => rc.open({ ...frame, sender: "x".repeat(65) }, KIND.chat)).toThrow("bad frame header");
    expect(() => rc.open({ ...frame, nonce_b64: "short" }, KIND.chat)).toThrow();
  });

  it("refuses a padded plaintext whose length prefix lies (crypto.rs unpad's two refusals)", () => {
    const rc = room();
    // The message key the way crypto.rs derives it, recomputed here from
    // the known key, so a plaintext of our choosing can be sealed.
    const mk = (kind: Uint8Array): Uint8Array =>
      hkdf(
        sha256,
        rc.key,
        new Uint8Array([...rc.roomId, ...u64le(1)]),
        new Uint8Array([...kind, ...utf8("peer-a"), ...u64le(9)]),
        32,
      );
    const aad = (kind: Uint8Array): Uint8Array =>
      new Uint8Array([...utf8("OH1"), ...kind, ...rc.roomId, ...u64le(1), ...utf8("peer-a"), ...u64le(9)]);
    const sealRaw = (padded: Uint8Array): { nonce_b64: string; ct_b64: string } => {
      const nonce = new Uint8Array(24).fill(5);
      return { nonce_b64: b64(nonce), ct_b64: b64(xchacha20poly1305(mk(KIND.chat), nonce, aad(KIND.chat)).encrypt(padded)) };
    };
    const header = { room_id_hex: KAT.room_hex, epoch: 1, sender: "peer-a", seq: 9 };
    // A length far past the end of its bucket.
    const lying = new Uint8Array(128);
    new DataView(lying.buffer).setUint32(0, 0xffffffff, true);
    expect(() => rc.open({ ...header, ...sealRaw(lying) }, KIND.chat)).toThrow("pad length out of range");
    // No room for the prefix at all.
    expect(() => rc.open({ ...header, ...sealRaw(new Uint8Array(3)) }, KIND.chat)).toThrow("short pad");
  });

  it("rotates as the core does: only the next epoch, and the old key opens nothing after it", () => {
    const host = room();
    const guest = room();
    const oldKey = host.key;
    const secret = { room_id_hex: KAT.room_hex, next_epoch: 2, next_key_b64: b64(new Uint8Array(32).fill(7)) };
    // The host seals the secret under the CURRENT key and the guest opens it with that key.
    const frame = host.seal("host", 900, KIND.rotate, utf8(JSON.stringify(secret)));
    const got = JSON.parse(new TextDecoder().decode(guest.open(frame, KIND.rotate)));
    expect(got).toEqual(secret);
    guest.applyRotation(got);
    expect(guest.epoch).toBe(2);
    expect(guest.key).toEqual(new Uint8Array(32).fill(7));
    // Only now does the host commit its own rotation; traffic after it opens with the new key.
    host.applyRotation(secret);
    expect(new TextDecoder().decode(guest.open(host.seal("host", 1, KIND.chat, utf8("after rotate")), KIND.chat))).toBe("after rotate");
    // ...and the old key no longer opens it (the epoch is part of the AAD).
    const stale = new RoomCrypto(host.roomId, 1, oldKey);
    expect(() => stale.open(host.seal("host", 2, KIND.chat, utf8("x")), KIND.chat)).toThrow("frame epoch 2");
    expect(stale.epoch).toBe(1);
    // A rotation that skips an epoch, or brings a short key, is refused and changes nothing.
    expect(() => guest.applyRotation({ ...secret, next_epoch: 4 })).toThrow("rotation does not follow");
    expect(() => guest.applyRotation({ ...secret, next_epoch: 3, next_key_b64: b64(new Uint8Array(31)) })).toThrow("rotation does not follow");
    expect(() => guest.applyRotation({ ...secret, next_epoch: 2 })).toThrow("rotation does not follow"); // the one it already applied
    expect(guest.epoch).toBe(2);
  });

  it("derives one direct room id for a pair, the same from both sides", async () => {
    const earth = await effectiveGk(GK, "earth");
    const a = dmRoomHex(earth, "12D3KooWAAA", "12D3KooWBBB");
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(dmRoomHex(earth, "12D3KooWBBB", "12D3KooWAAA")).toBe(a);
    expect(dmRoomHex(earth, "12D3KooWAAA", "12D3KooWCCC")).not.toBe(a);
    const mars = await effectiveGk(GK, "mars");
    expect(dmRoomHex(mars, "12D3KooWAAA", "12D3KooWBBB")).not.toBe(a);
  });
});

describe("browser protocol: the join and its voucher", () => {
  it("signs exactly rooms.rs join_voucher_message, with the joiner's own key", () => {
    const seed = new Uint8Array(32).fill(3);
    const pub = ed25519PublicKey(seed);
    const peer = peerIdFromPublic(pub);
    const gk = unhex(KAT.earth_gk_hex)!;
    const env = buildJoin(KAT.room_hex, peer, "alice (browser)", gk, pub, (m) => ed25519Sign(m, seed));
    expect(Object.keys(env)).toEqual(["Join"]);
    const join = env.Join;
    expect(Object.keys(join)).toEqual([
      "room_id_hex",
      "guest_id",
      "guest_nonce_b64",
      "guest_proof_b64",
      "name",
      "voucher",
    ]);
    expect(join.room_id_hex).toBe(KAT.room_hex);
    expect(join.guest_id).toBe(peer);
    expect(join.name).toBe("alice (browser)");
    expect(join.voucher).not.toBeNull();
    const nonce = unb64Exact(join.guest_nonce_b64, 16);
    expect(nonce).not.toBeNull();
    // The voucher's "device key" is the browser's chat key, its 32 raw bytes.
    expect(join.voucher!.device_pub_key_b64).toBe(b64(pub));
    // The message: OH1-join-voucher-v1|room|guest|nonce — the nonce as it travels.
    const message = utf8(`OH1-join-voucher-v1|${KAT.room_hex}|${peer}|${join.guest_nonce_b64}`);
    expect(joinVoucherMessage(KAT.room_hex, peer, join.guest_nonce_b64)).toEqual(message);
    expect(nodeVerifyWith(pub, message, unb64(join.voucher!.sig_b64))).toBe(true);
    // The admission proof is over the same nonce, under the effective GK.
    expect(join.guest_proof_b64).toBe(b64(admissionProof(gk, peer, nonce!)));
    // No portal `beats` flag: a browser sends no liveness beat.
    expect(JSON.stringify(env)).not.toContain("beats");
  });

  it("makes a fresh nonce and proof for every Join", () => {
    const seed = new Uint8Array(32).fill(3);
    const pub = ed25519PublicKey(seed);
    const peer = peerIdFromPublic(pub);
    const one = buildJoin(KAT.room_hex, peer, "a", GK, pub, (m) => ed25519Sign(m, seed)).Join;
    const two = buildJoin(KAT.room_hex, peer, "a", GK, pub, (m) => ed25519Sign(m, seed)).Join;
    expect(one.guest_nonce_b64).not.toBe(two.guest_nonce_b64);
    expect(one.guest_proof_b64).not.toBe(two.guest_proof_b64);
    expect(one.voucher!.sig_b64).not.toBe(two.voucher!.sig_b64);
  });

  it("sanitizes a display name as rooms.rs sanitize_name does", () => {
    expect(sanitizeName("  Ada\u0007  ")).toBe("Ada");
    expect(sanitizeName("x".repeat(40)).length).toBe(32);
    expect(sanitizeName("Ada\u0085L")).toBe("AdaL");
    expect(sanitizeName("   ")).toBe("");
  });
});

describe("browser protocol: reading untrusted envelopes as serde does", () => {
  const frame = {
    room_id_hex: KAT.room_hex,
    epoch: 1,
    sender: KAT.peer_id,
    seq: 5,
    nonce_b64: "AAAA",
    ct_b64: "BBBB",
  };

  it("reads every variant the core writes, with its required fields", () => {
    expect(parseEnvelope({ KeyDelivery: { room_id_hex: KAT.room_hex, epoch: 1, key_ct_b64: "AA", members: [{ peer: "a", name: "b" }] } })).toEqual({
      KeyDelivery: { room_id_hex: KAT.room_hex, epoch: 1, key_ct_b64: "AA", members: [{ peer: "a", name: "b" }] },
    });
    expect(parseEnvelope({ Members: { frame } })).toEqual({ Members: { frame } });
    expect(parseEnvelope({ Chat: { frame } })).toEqual({ Chat: { frame } });
    expect(parseEnvelope({ Rotate: { frame } })).toEqual({ Rotate: { frame } });
    expect(parseEnvelope({ Clear: { frame } })).toEqual({ Clear: { frame } });
    expect(parseEnvelope({ DmInvite: { room_id_hex: KAT.room_hex, key_ct_b64: "AA" } })).toEqual({
      DmInvite: { room_id_hex: KAT.room_hex, key_ct_b64: "AA" },
    });
    expect(parseEnvelope({ Leave: { room_id_hex: KAT.room_hex } })).toEqual({ Leave: { room_id_hex: KAT.room_hex } });
    expect(parseEnvelope({ Ack: null })).toEqual({ Ack: null });
    expect(parseEnvelope({ Error: { message: "join refused" } })).toEqual({ Error: { message: "join refused" } });
    // A Join without a voucher reads as one with none (serde's default).
    expect(parseEnvelope({ Join: { room_id_hex: KAT.room_hex, guest_id: "a", guest_nonce_b64: "n", guest_proof_b64: "p", name: "x" } })).toEqual({
      Join: { room_id_hex: KAT.room_hex, guest_id: "a", guest_nonce_b64: "n", guest_proof_b64: "p", name: "x", voucher: null },
    });
    // Fields serde does not know are ignored, as serde ignores them.
    expect(parseEnvelope({ DmInvite: { room_id_hex: KAT.room_hex, key_ct_b64: "AA", frame } })).toEqual({
      DmInvite: { room_id_hex: KAT.room_hex, key_ct_b64: "AA" },
    });
    expect(envelopeKind(parseEnvelope({ Clear: { frame } })!)).toBe("Clear");
  });

  it("refuses what serde would refuse", () => {
    const bad: unknown[] = [
      null,
      "Chat",
      42,
      [],
      {},
      { Chat: { frame }, Leave: { room_id_hex: KAT.room_hex } }, // two variants
      { Profile: { frame } }, // the portal's extensions
      { Ping: { frame } },
      { Chat: {} },
      { Chat: { frame: { ...frame, seq: "5" } } },
      { Chat: { frame: { ...frame, seq: 1.5 } } },
      { Chat: { frame: { ...frame, epoch: -1 } } },
      { Chat: { frame: { ...frame, sender: 7 } } },
      { KeyDelivery: { room_id_hex: KAT.room_hex, epoch: 1, key_ct_b64: "AA" } }, // no members
      { KeyDelivery: { room_id_hex: KAT.room_hex, epoch: 1, key_ct_b64: "AA", members: [{ peer: "a" }] } },
      { DmInvite: { room_id_hex: KAT.room_hex } },
      { Leave: {} },
      { Ack: "Ack" },
      { Ack: {} },
      { Error: {} },
      { Error: { message: 1 } },
      { Join: { room_id_hex: KAT.room_hex, guest_id: "a", guest_nonce_b64: "n", guest_proof_b64: "p", name: "x", voucher: { device_pub_key_b64: "k" } } },
      { Join: { room_id_hex: KAT.room_hex, guest_id: "a", guest_nonce_b64: "n", guest_proof_b64: "p", name: "x", voucher: "no" } },
    ];
    for (const value of bad) expect(parseEnvelope(value)).toBeNull();
  });

  it("reads a drain answer only in the hub's item shape, bounded", () => {
    const item = { to: "t", from: "f", public_key_b64: "k", env_json: "{}", ts_ms: 1, sig_b64: "s" };
    expect(parseMailItems({ items: [item] })).toEqual([item]);
    expect(parseMailItems({ items: new Array(100).fill(item) }).length).toBe(MAIL_ITEMS_MAX);
    expect(parseMailItems({ items: [] })).toEqual([]);
    expect(parseMailItems({})).toEqual([]);
    expect(parseMailItems(null)).toEqual([]);
    expect(parseMailItems({ items: [item, { ...item, ts_ms: "1" }] })).toEqual([]);
    expect(parseMailItems({ items: [item, "x"] })).toEqual([]);
  });
});

describe("browser protocol: the public key a peer id names", () => {
  it("reads back the key of every peer id the site's derivation makes", () => {
    // The golden of modelswarm-identity installation.rs: seed [9u8; 32].
    const nine = new Uint8Array(32).fill(9);
    const pub = ed25519PublicKey(nine);
    const peer = peerIdFromPublic(pub);
    expect(peer).toBe("12D3KooWSrKnMZUcSxK8G7wmBbXdU8nFEfWGhLu6H8xjn8LmCSJb");
    expect(publicKeyFromPeerId(peer)).toEqual(pub);
    expect(isPeerId(peer)).toBe(true);
    expect(isPeerId(KAT.peer_id)).toBe(true);
    expect(publicKeyFromPeerId(KAT.peer_id)).toEqual(unb64Exact(KAT.public_key_b64, 36)!.subarray(4));
  });

  it("names no key for what is not one peer id of that shape", () => {
    const pub = ed25519PublicKey(new Uint8Array(32).fill(9));
    const peer = peerIdFromPublic(pub);
    for (const bad of [
      "",
      "1" + peer, // a leading zero byte the re-encoding drops
      peer + "1",
      peer.slice(0, -1),
      "0OIl" + peer.slice(4), // characters outside base58btc
      peer.toUpperCase(),
      "x".repeat(129),
      "not a peer id",
    ]) {
      expect(publicKeyFromPeerId(bad)).toBeNull();
      expect(isPeerId(bad)).toBe(false);
    }
  });
});

describe("browser protocol: mailbox items and the hub client", () => {
  it("signs an item over exactly hub.rs mail_canonical, and reads it back", () => {
    const seed = new Uint8Array(32).fill(21);
    const pub = ed25519PublicKey(seed);
    const signer = { peerId: peerIdFromPublic(pub), publicKeyB64: b64(publicKeyProtobuf(pub)), sign: (m: Uint8Array) => ed25519Sign(m, seed) };
    const env = { Leave: { room_id_hex: KAT.room_hex } } as const;
    const item = mailItem(signer, "12D3KooWTarget", env, 1700000000000);
    expect(item).toEqual({
      to: "12D3KooWTarget",
      from: signer.peerId,
      public_key_b64: signer.publicKeyB64,
      env_json: JSON.stringify({ Leave: { room_id_hex: KAT.room_hex } }),
      ts_ms: 1700000000000,
      sig_b64: item.sig_b64,
    });
    expect(mailCanonical(item.from, item.to, item.ts_ms, item.env_json)).toEqual(
      utf8(`OH1-mail-v1|${signer.peerId}|12D3KooWTarget|1700000000000|${item.env_json}`),
    );
    // Verified by node:crypto over the canonical bytes — and by the reader.
    expect(nodeVerifyWith(pub, mailCanonical(item.from, item.to, item.ts_ms, item.env_json), unb64(item.sig_b64))).toBe(true);
    expect(verifyMailItem(item)).toBe(signer.peerId);
  });

  it("refuses a tampered, misclaimed or missigned item", () => {
    const seed = new Uint8Array(32).fill(21);
    const other = new Uint8Array(32).fill(22);
    const pub = ed25519PublicKey(seed);
    const signer = { peerId: peerIdFromPublic(pub), publicKeyB64: b64(publicKeyProtobuf(pub)), sign: (m: Uint8Array) => ed25519Sign(m, seed) };
    const good = mailItem(signer, "12D3KooWTarget", { Ack: null }, 1);
    expect(verifyMailItem(good)).toBe(signer.peerId);
    expect(() => verifyMailItem({ ...good, env_json: '{"Join":{}}' })).toThrow("signature verification failed");
    // Signed by A, claiming B's id: the key must derive `from`.
    expect(() => verifyMailItem({ ...good, from: peerIdFromPublic(ed25519PublicKey(other)) })).toThrow("does not derive sender");
    // A's id with B's key aboard.
    expect(() => verifyMailItem({ ...good, public_key_b64: b64(publicKeyProtobuf(ed25519PublicKey(other))) })).toThrow("does not derive sender");
    // Signed by another key altogether.
    const stranger = { ...signer, sign: (m: Uint8Array) => ed25519Sign(m, other) };
    expect(() => verifyMailItem(mailItem(stranger, good.to, { Ack: null }, 1))).toThrow("signature verification failed");
    expect(() => verifyMailItem({ ...good, ts_ms: good.ts_ms + 1 })).toThrow();
    expect(() => verifyMailItem({ ...good, sig_b64: "AAAA" })).toThrow();
    expect(() => verifyMailItem({ ...good, public_key_b64: "AAAA" })).toThrow("bad libp2p public key protobuf");
  });

  it("signs a registration over hub.rs canonical with no addresses", async () => {
    const seed = new Uint8Array(32).fill(5);
    const pub = ed25519PublicKey(seed);
    const peer = peerIdFromPublic(pub);
    const pubB64 = b64(publicKeyProtobuf(pub));
    const seen: { url: string; init: RequestInit }[] = [];
    const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
      seen.push({ url, init: init ?? {} });
      return new Response("{}", { status: 200 });
    };
    const hub = new Hub("", fetchImpl);
    expect(await hub.reg(peer, pubB64, (m) => ed25519Sign(m, seed))).toEqual({ status: 200, retryAfterMs: null });
    const call = seen[0]!;
    expect(call.url).toBe("/api/hub/reg");
    expect(call.init.method).toBe("PUT");
    expect((call.init.headers as Record<string, string>)["content-type"]).toBe("application/json");
    const body = JSON.parse(call.init.body as string);
    expect(body).toEqual({ peer_id: peer, public_key_b64: pubB64, addrs: [], ts_ms: body.ts_ms, sig_b64: body.sig_b64 });
    expect(regCanonical(peer, pubB64, [], body.ts_ms)).toEqual(utf8(`OH1-reg|${peer}|${pubB64}||${body.ts_ms}`));
    expect(nodeVerifyWith(pub, regCanonical(peer, pubB64, [], body.ts_ms), unb64(body.sig_b64))).toBe(true);
  });

  it("pushes at most 16 items in one POST, and drains with a signature the registered key verifies", async () => {
    const seed = new Uint8Array(32).fill(5);
    const pub = ed25519PublicKey(seed);
    const peer = peerIdFromPublic(pub);
    const pubB64 = b64(publicKeyProtobuf(pub));
    const signer = { peerId: peer, publicKeyB64: pubB64, sign: (m: Uint8Array) => ed25519Sign(m, seed) };
    const item = mailItem(signer, "12D3KooWTarget", { Ack: null }, 7);
    const seen: { url: string; init: RequestInit }[] = [];
    const answers: Response[] = [];
    const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
      seen.push({ url, init: init ?? {} });
      return answers.shift() ?? new Response("{}", { status: 200 });
    };
    const hub = new Hub("", fetchImpl);
    expect(await hub.mailPush(peer, pubB64, signer.sign, [item])).toEqual({ status: 200, retryAfterMs: null });
    expect(seen[0]!.url).toBe("/api/hub/inbox");
    expect(seen[0]!.init.method).toBe("POST");
    expect(JSON.parse(seen[0]!.init.body as string)).toEqual({ items: [item] });
    expect(await hub.mailPush(peer, pubB64, signer.sign, new Array(16).fill(item))).toEqual({ status: 200, retryAfterMs: null });
    expect(JSON.parse(seen[1]!.init.body as string).items.length).toBe(HUB_INBOX_BATCH_MAX);
    await expect(hub.mailPush(peer, pubB64, signer.sign, new Array(17).fill(item))).rejects.toThrow("1..16");
    await expect(hub.mailPush(peer, pubB64, signer.sign, [])).rejects.toThrow("1..16");

    answers.push(new Response(JSON.stringify({ items: [item] }), { status: 200 }));
    const drained = await hub.mailDrain(peer, signer.sign);
    expect(drained.status).toBe(200);
    expect(drained.items).toEqual([item]);
    const url = new URL(seen[2]!.url, "http://tracker.local");
    expect(url.pathname).toBe(`/api/hub/inbox/${peer}`);
    expect(seen[2]!.init.method).toBe("GET");
    expect(Math.abs(Number(url.searchParams.get("ts_ms")) - Date.now())).toBeLessThan(60_000);
    expect(nodeVerifyWith(pub, utf8(`OH1-drain-v1|${peer}|${url.searchParams.get("ts_ms")}`), unb64(url.searchParams.get("sig_b64")!))).toBe(true);
  });

  it("reports a status as it came, and 0 when nothing answered", async () => {
    const seed = new Uint8Array(32).fill(5);
    const pub = ed25519PublicKey(seed);
    const peer = peerIdFromPublic(pub);
    const pubB64 = b64(publicKeyProtobuf(pub));
    const sign = (m: Uint8Array) => ed25519Sign(m, seed);
    let answer: Response | Error = new Response("no", { status: 429 });
    const fetchImpl = async (): Promise<Response> => {
      if (answer instanceof Error) throw answer;
      return answer;
    };
    const hub = new Hub("", fetchImpl);
    expect(await hub.reg(peer, pubB64, sign)).toEqual({ status: 429, retryAfterMs: null });
    answer = new Response("forbidden", { status: 403 });
    expect((await hub.mailDrain(peer, sign)).status).toBe(403);
    answer = new TypeError("network refused");
    expect(await hub.reg(peer, pubB64, sign)).toEqual({ status: 0, retryAfterMs: null });
    expect(await hub.mailPush(peer, pubB64, sign, [mailItem({ peerId: peer, publicKeyB64: pubB64, sign }, peer, { Ack: null }, 1)])).toEqual({ status: 0, retryAfterMs: null });
    expect(await hub.mailDrain(peer, sign)).toEqual({ status: 0, retryAfterMs: null, items: [] });
    // An answer that is not JSON, or not the hub's shape, carries no items.
    answer = new Response("<html>502</html>", { status: 502 });
    expect(await hub.mailDrain(peer, sign)).toEqual({ status: 502, retryAfterMs: null, items: [] });
    answer = new Response("not json", { status: 200 });
    expect(await hub.mailDrain(peer, sign)).toEqual({ status: 0, retryAfterMs: null, items: [] });
    answer = new Response(JSON.stringify({ items: "nope" }), { status: 200 });
    expect(await hub.mailDrain(peer, sign)).toEqual({ status: 200, retryAfterMs: null, items: [] });
  });

  it("a drain the hub refuses with 400 is answered as the CLOCK's refusal, and only a drain's", async () => {
    const seed = new Uint8Array(32).fill(5);
    const pub = ed25519PublicKey(seed);
    const peer = peerIdFromPublic(pub);
    const pubB64 = b64(publicKeyProtobuf(pub));
    const sign = (m: Uint8Array) => ed25519Sign(m, seed);
    let answer: Response = new Response(JSON.stringify({ error: { code: "stale_timestamp" } }), { status: 400 });
    const fetchImpl = async (): Promise<Response> => answer;
    const hub = new Hub("", fetchImpl);
    expect(await hub.mailDrain(peer, sign)).toEqual({ status: 400, retryAfterMs: null, items: [], clockOff: true });
    answer = new Response("forbidden", { status: 403 });
    expect(await hub.mailDrain(peer, sign)).toEqual({ status: 403, retryAfterMs: null, items: [] });
    answer = new Response("bad", { status: 400 });
    expect(await hub.reg(peer, pubB64, sign)).toEqual({ status: 400, retryAfterMs: null }); // a registration's 400 is a status, for the node to name
  });

  it("a refusal's Retry-After travels in its answer — so many seconds, or a time of day read on the site's clock; none, nonsense, or a past time as no wait", async () => {
    const seed = new Uint8Array(32).fill(5);
    const pub = ed25519PublicKey(seed);
    const peer = peerIdFromPublic(pub);
    const pubB64 = b64(publicKeyProtobuf(pub));
    const sign = (m: Uint8Array) => ed25519Sign(m, seed);
    const now = Date.UTC(2026, 11, 27, 12, 0, 0);
    let answer: Response = new Response("no", { status: 503 }); // no Retry-After at all
    const fetchImpl = async (): Promise<Response> => answer;
    const hub = new Hub("", fetchImpl, () => now);
    expect(await hub.reg(peer, pubB64, sign)).toEqual({ status: 503, retryAfterMs: null });
    answer = new Response("no", { status: 503, headers: { "retry-after": "120" } });
    expect(await hub.reg(peer, pubB64, sign)).toEqual({ status: 503, retryAfterMs: 120_000 });
    answer = new Response("no", { status: 503, headers: { "retry-after": "soon" } });
    expect(await hub.mailPush(peer, pubB64, sign, [mailItem({ peerId: peer, publicKeyB64: pubB64, sign }, peer, { Ack: null }, 1)])).toEqual({
      status: 503,
      retryAfterMs: null,
    });
    answer = new Response("no", { status: 503, headers: { "retry-after": "1e9" } });
    expect(await hub.reg(peer, pubB64, sign)).toEqual({ status: 503, retryAfterMs: null });
    // A time of day is the SITE's to read: its Date on the same answer says its clock runs four minutes ahead of this device's.
    const site = new Date(now + 4 * 60_000).toUTCString();
    answer = new Response("no", { status: 429, headers: { "retry-after": new Date(now + 4 * 60_000 + 90_000).toUTCString(), date: site } });
    expect(await hub.reg(peer, pubB64, sign)).toEqual({ status: 429, retryAfterMs: 90_000 }); // not the four minutes and a half this device would read
    // A time this device's clock calls future, but already past by the site's: no wait at all.
    answer = new Response("no", { status: 429, headers: { "retry-after": new Date(now + 3 * 60_000).toUTCString(), date: site } });
    expect(await hub.reg(peer, pubB64, sign)).toEqual({ status: 429, retryAfterMs: 0 });
    // Taken is taken: a 200 carrying the header asks for no wait.
    answer = new Response("{}", { status: 200, headers: { "retry-after": "120" } });
    expect(await hub.reg(peer, pubB64, sign)).toEqual({ status: 200, retryAfterMs: null });
  });

  it("a Retry-After longer than five minutes waits FIVE MINUTES, not what it says — so many seconds, or a time of day", async () => {
    const seed = new Uint8Array(32).fill(5);
    const pub = ed25519PublicKey(seed);
    const peer = peerIdFromPublic(pub);
    const pubB64 = b64(publicKeyProtobuf(pub));
    const sign = (m: Uint8Array) => ed25519Sign(m, seed);
    const now = Date.UTC(2026, 11, 27, 12, 0, 0);
    let answer: Response = new Response("no", { status: 503 });
    const fetchImpl = async (): Promise<Response> => answer;
    const hub = new Hub("", fetchImpl, () => now);
    expect(RETRY_AFTER_MAX_MS).toBe(5 * 60_000);
    // An hour — a proxy's idea of a maintenance window, on a tab left open.
    answer = new Response("no", { status: 503, headers: { "retry-after": "3600" } });
    expect(await hub.reg(peer, pubB64, sign)).toEqual({ status: 503, retryAfterMs: RETRY_AFTER_MAX_MS });
    // The most the shape allows: thirty-odd years.
    answer = new Response("no", { status: 429, headers: { "retry-after": "999999999" } });
    expect(await hub.reg(peer, pubB64, sign)).toEqual({ status: 429, retryAfterMs: RETRY_AFTER_MAX_MS });
    // A time of day an hour off — read on the site's clock, which runs five minutes behind this device's.
    const site = new Date(now - 5 * 60_000).toUTCString();
    answer = new Response("no", { status: 429, headers: { "retry-after": new Date(now + 3_600_000).toUTCString(), date: site } });
    expect(await hub.reg(peer, pubB64, sign)).toEqual({ status: 429, retryAfterMs: RETRY_AFTER_MAX_MS });
    // Five minutes is five minutes: waited whole.
    answer = new Response("no", { status: 503, headers: { "retry-after": "301" } });
    expect(await hub.mailPush(peer, pubB64, sign, [mailItem({ peerId: peer, publicKeyB64: pubB64, sign }, peer, { Ack: null }, 1)])).toEqual({
      status: 503,
      retryAfterMs: RETRY_AFTER_MAX_MS,
    });
    answer = new Response("no", { status: 503, headers: { "retry-after": "300" } });
    expect(await hub.reg(peer, pubB64, sign)).toEqual({ status: 503, retryAfterMs: 300_000 });
  });

  it("SiteClock: the device's clock until the site said its own — then the site's word plus the device's elapsed time, set anew by every answer", () => {
    let now = 1_700_000_000_123;
    const clock = new SiteClock(() => now);
    expect(clock.stamp()).toBe(1_700_000_000_123);
    expect(clock.siteTime()).toBeNull(); // the site said nothing yet
    clock.note(new Response("{}", { headers: { date: "not a date" } }));
    clock.note(new Response("{}")); // no Date at all
    expect(clock.stamp()).toBe(1_700_000_000_123);
    expect(clock.siteTime()).toBeNull();
    // An HTTP date names a whole second: the stamp is that second — the device's
    // fraction of it is not the site's to know — and the device's time from there.
    clock.note(new Response("{}", { headers: { date: new Date(1_700_000_600_000).toUTCString() } }));
    expect(clock.stamp()).toBe(1_700_000_600_000);
    now += 1_000;
    expect(clock.stamp()).toBe(1_700_000_601_000);
    // The site's next word is the one that counts (the device's clock moved again, or the site's did).
    clock.note(new Response("x", { headers: { date: new Date(1_700_000_000_000).toUTCString() } }));
    expect(clock.stamp()).toBe(1_700_000_000_000);
    now += 250;
    expect(clock.stamp()).toBe(1_700_000_000_250);
  });

  it("what the hub signs for itself is stamped on the site's time, read off each answer's Date", async () => {
    const seed = new Uint8Array(32).fill(5);
    const pub = ed25519PublicKey(seed);
    const peer = peerIdFromPublic(pub);
    const pubB64 = b64(publicKeyProtobuf(pub));
    const sign = (m: Uint8Array) => ed25519Sign(m, seed);
    /** The device's clock, and the site's: five minutes BEHIND it, then nine ahead. */
    let now = Date.UTC(2026, 11, 27, 12, 0, 0);
    let site = now - 5 * 60_000;
    const registrations: Record<string, unknown>[] = [];
    const drains: URL[] = [];
    const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
      if ((init?.method ?? "GET") === "GET") drains.push(new URL(url, "http://tracker.local"));
      if (init?.body) registrations.push(JSON.parse(init.body as string));
      return new Response("{}", { status: 200, headers: { date: new Date(site).toUTCString() } });
    };
    const hub = new Hub("", fetchImpl, () => now);
    // The first call knows nothing of the site's time: the device's own.
    expect(hub.siteTime()).toBeNull();
    expect(await hub.reg(peer, pubB64, sign)).toEqual({ status: 200, retryAfterMs: null });
    expect(registrations[0]?.ts_ms).toBe(now);
    // The site said its time on that answer: stamped so from now on — and signed over that time.
    expect(await hub.reg(peer, pubB64, sign)).toEqual({ status: 200, retryAfterMs: null });
    expect(hub.siteTime()).toBe(now - 5 * 60_000);
    expect(registrations[1]?.ts_ms).toBe(now - 5 * 60_000);
    expect(nodeVerifyWith(pub, regCanonical(peer, pubB64, [], now - 5 * 60_000), unb64(registrations[1]!.sig_b64 as string))).toBe(true);
    expect((await hub.mailDrain(peer, sign)).status).toBe(200);
    const ts = Number(drains[0]?.searchParams.get("ts_ms"));
    expect(ts).toBe(now - 5 * 60_000);
    expect(nodeVerifyWith(pub, drainCanonical(peer, ts), unb64(drains[0]!.searchParams.get("sig_b64")!))).toBe(true);
    // The clocks part company: the site's is nine minutes AHEAD now. The next
    // call still carries the last word the site said; the one behind it, the new.
    now += 60_000;
    site = now + 9 * 60_000;
    await hub.reg(peer, pubB64, sign);
    expect(registrations[2]?.ts_ms).toBe(now - 5 * 60_000);
    await hub.reg(peer, pubB64, sign);
    expect(registrations[3]?.ts_ms).toBe(now + 9 * 60_000);
    expect(nodeVerifyWith(pub, regCanonical(peer, pubB64, [], now + 9 * 60_000), unb64(registrations[3]!.sig_b64 as string))).toBe(true);
    expect(hub.siteTime()).toBe(now + 9 * 60_000);
  });

  it("carries the core's bounds", () => {
    expect(HUB_INBOX_BATCH_MAX).toBe(16);
    expect(MAIL_ITEMS_MAX).toBe(64);
    expect(MAIL_ITEM_MAX_JSON).toBe(70 * 1024);
    expect(DM_FRAME_MAX_B64).toBe(64 * 1024);
  });
});
