// The room protocol's wire side for the browser client — a port of the
// OnlyHumans web portal's transport (OnlyHumans-main portal/portal.ts),
// which speaks the Rust core (onlyhumans-core: crypto.rs, rooms.rs, hub.rs)
// byte for byte. Every byte format below is the portal's, and the parts the
// portal checks against the core's own known-answer vectors are checked the
// same way here (tests/browser-protocol.test.ts, the vectors of kat.json):
//
//   - room word -> effective GK: Argon2id (64 MiB, t=3, p=1) over the salt
//     SHA-256("OH1-pass-v2|" | gk | word)              [rooms.rs effective_gk]
//   - room id: SHA-256("OH1-room-v1|" | gk), first 16 bytes
//                                                      [rooms.rs global_room_hex]
//   - admission proof: HKDF-SHA256(GK, salt=[], info="adm"|peer|nonce)
//                                                      [crypto.rs admission_proof]
//   - key delivery: XChaCha20-Poly1305 under a key and nonce HKDF-derived
//     from (GK, room, epoch, recipient); AAD = "OH1"|kind|room|epoch|sender|seq
//                                                      [crypto.rs seal_room_key]
//   - sealed frames: a per-message subkey HKDF(room key, room|epoch,
//     kind|sender|seq) over [len:4 LE][body] padded to a size bucket
//                                                      [crypto.rs RoomCrypto]
//   - the site's mailbox: each item signed over OH1-mail-v1|from|to|ts|env
//                                                      [hub.rs mail_canonical]
//
// New here, each marked where it stands: the join voucher a Join carries
// into the account's room (rooms.rs join_voucher_message — the portal has
// none), reading the public key back out of a peer id (identity.rs
// public_key_of), a strict reader for the envelopes strangers send, and
// this site's own hub paths (/api/hub/*, hub.rs).
//
// The portal is one library ahead on Ed25519 (@noble/curves); this is the
// site's @noble/ed25519, through lib/browser/ed25519.

import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { argon2id } from "hash-wasm";
import { ed25519Verify } from "./ed25519";

// ---------------------------------------------------------------- encoding

const B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const B58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** URL-safe base64 without padding — crypto.rs `base64`. */
export function b64(data: Uint8Array): string {
  let out = "";
  for (let i = 0; i < data.length; i += 3) {
    const b0 = data[i]!,
      b1 = data[i + 1] ?? 0,
      b2 = data[i + 2] ?? 0;
    const n = (b0 << 16) | (b1 << 8) | b2;
    out += B64_ALPHABET[(n >> 18) & 63]! + B64_ALPHABET[(n >> 12) & 63]!;
    if (i + 1 < data.length) out += B64_ALPHABET[(n >> 6) & 63]!;
    if (i + 2 < data.length) out += B64_ALPHABET[n & 63]!;
  }
  return out;
}

/** The portal's reader for the base64 above: throws on a character that is
 *  not of the alphabet, and otherwise decodes exactly as crypto.rs
 *  `unbase64_vec` does (a length that is not a multiple of four included). */
export function unb64(s: string): Uint8Array {
  const vals = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) {
    const idx = B64_ALPHABET.indexOf(s[i]!);
    if (idx < 0) throw new Error("invalid base64 character");
    vals[i] = idx;
  }
  const out = new Uint8Array(Math.floor((s.length * 3) / 4) + 2);
  let o = 0;
  for (let i = 0; i < vals.length; i += 4) {
    const c = vals.subarray(i, i + 4);
    let n = 0;
    for (let k = 0; k < c.length; k++) n |= c[k]! << (18 - 6 * k);
    out[o++] = (n >> 16) & 0xff;
    if (c.length > 2) out[o++] = (n >> 8) & 0xff;
    if (c.length > 3) out[o++] = n & 0xff;
  }
  return out.subarray(0, o);
}

/** The same base64, read as exactly `length` bytes — or null when the text
 *  is not of the alphabet, has another length than `b64` gives for that many
 *  bytes (the core's reader takes a stray character at the end: one whose
 *  top bits become a byte — no encoding of ours writes one), or does not
 *  decode to that many bytes. For every fixed-size field a stranger sends. */
export function unb64Exact(s: string, length: number): Uint8Array | null {
  if (s.length !== Math.ceil((length * 4) / 3)) return null;
  try {
    const bytes = unb64(s);
    return bytes.length === length ? bytes : null;
  } catch {
    return null;
  }
}

/** Standard base64 WITH padding (the alphabet the account server's
 *  heartbeat takes for a chat identity's proof — agent_dm.rs
 *  `ownership_proof_of`). Strict: the whole alphabet, nothing else. */
function stdB64Value(ch: string): number {
  if (ch >= "A" && ch <= "Z") return ch.charCodeAt(0) - 65;
  if (ch >= "a" && ch <= "z") return ch.charCodeAt(0) - 97 + 26;
  if (ch >= "0" && ch <= "9") return ch.charCodeAt(0) - 48 + 52;
  if (ch === "+") return 62;
  if (ch === "/") return 63;
  return -1;
}

export function unStdB64(s: string): Uint8Array | null {
  if (s.length % 4 !== 0) return null;
  // Padding: at most two characters, and only at the very end.
  const pad = s.indexOf("=");
  if (pad !== -1 && !(pad === s.length - 1 || (pad === s.length - 2 && s.endsWith("==")))) return null;
  const end = pad === -1 ? s.length : pad;
  // Six bits a character; only the low 16 ever matter (the byte being
  // assembled and what is left of the character before it).
  let n = 0;
  let bits = 0;
  const out: number[] = [];
  for (let i = 0; i < end; i++) {
    const v = stdB64Value(s[i]!);
    if (v < 0) return null;
    n = ((n << 6) | v) & 0xffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((n >> bits) & 0xff);
    }
  }
  return Uint8Array.from(out);
}

export const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);
export const fromUtf8 = (b: Uint8Array): string => new TextDecoder().decode(b);

export function concat(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** A `u64` as its 8 little-endian bytes (the Rust `to_le_bytes`). Only a
 *  safe non-negative integer has them: anything else would be silent zero
 *  bytes inside an AAD. */
export const u64le = (v: number): Uint8Array => {
  if (!Number.isSafeInteger(v) || v < 0) throw new Error("not a safe non-negative integer");
  const out = new Uint8Array(8);
  let rest = v;
  for (let i = 0; i < 8; i++) {
    out[i] = rest % 256;
    rest = Math.floor(rest / 256);
  }
  return out;
};

export function hex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

/** Hex, lower or upper case, of even length — or null. */
export function unhex(s: string): Uint8Array | null {
  if (s.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(s)) return null;
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

/** A room id as every room id travels: 32 lowercase hex characters. */
export function isRoomHex(s: string): boolean {
  return s.length === 32 && /^[0-9a-f]{32}$/.test(s);
}

// ------------------------------------------------------------- libp2p ids

// libp2p Ed25519 PublicKey protobuf: { varint type=1; bytes data(32) }
// PeerId = base58btc(identity multihash of that protobuf).
export function publicKeyProtobuf(pubRaw: Uint8Array): Uint8Array {
  return concat(new Uint8Array([0x08, 0x01, 0x12, 0x20]), pubRaw);
}

/** The fixed-shape libp2p Ed25519 PublicKey protobuf
 *  [0x08,0x01,0x12,0x20] + 32 bytes (36 total), as the portal reads it. */
export function ed25519RawFromProtobuf(protobuf: Uint8Array): Uint8Array {
  if (
    protobuf.length !== 36 ||
    protobuf[0] !== 0x08 ||
    protobuf[1] !== 0x01 ||
    protobuf[2] !== 0x12 ||
    protobuf[3] !== 0x20
  ) {
    throw new Error("bad libp2p public key protobuf");
  }
  return protobuf.subarray(4);
}

export function peerIdFromPublic(pubRaw: Uint8Array): string {
  const protobuf = publicKeyProtobuf(pubRaw);
  const mh = concat(new Uint8Array([0x00, protobuf.length]), protobuf); // identity multihash
  let n = 0n;
  for (const byte of mh) n = n * 256n + BigInt(byte);
  let out = "";
  while (n > 0n) {
    out = B58_ALPHABET[Number(n % 58n)] + out;
    n /= 58n;
  }
  // leading zero bytes encode as leading '1's
  for (const byte of mh) {
    if (byte !== 0) break;
    out = "1" + out;
  }
  return out;
}

/** The bytes a base58btc (Bitcoin alphabet) text names — or null for one
 *  character outside it. */
function base58Decode(text: string): Uint8Array | null {
  if (text.length === 0) return new Uint8Array(0);
  let n = 0n;
  for (const ch of text) {
    const idx = B58_ALPHABET.indexOf(ch);
    if (idx < 0) return null;
    n = n * 58n + BigInt(idx);
  }
  const bytes: number[] = [];
  while (n > 0n) {
    bytes.unshift(Number(n & 0xffn));
    n >>= 8n;
  }
  for (const ch of text) {
    if (ch !== "1") break;
    bytes.unshift(0);
  }
  return Uint8Array.from(bytes);
}

/** NEW (not the portal's): the Ed25519 public key a peer id names — what
 *  `Identity::public_key_of` reads in the core, so a chat identity's proof
 *  is verified by the very key its id is made of. Null unless the text is a
 *  base58 identity multihash of exactly the Ed25519 protobuf shape AND
 *  re-encodes to the same text (no second spelling of an id). */
export function publicKeyFromPeerId(peerId: string): Uint8Array | null {
  if (peerId.length > 128) return null;
  const bytes = base58Decode(peerId);
  if (!bytes || bytes.length !== 38 || bytes[0] !== 0x00 || bytes[1] !== 0x24) return null;
  let raw: Uint8Array;
  try {
    raw = ed25519RawFromProtobuf(bytes.subarray(2));
  } catch {
    return null; // base58 and a multihash, but not the Ed25519 protobuf shape: throws nowhere
  }
  return peerIdFromPublic(raw) === peerId ? raw : null;
}

/** Whether `text` is a peer id at all (the shape above, nothing more). */
export function isPeerId(text: string): boolean {
  return publicKeyFromPeerId(text) !== null;
}

// ----------------------------------------------------------------- crypto

export function normalizeWord(word: string): string {
  return word.trim().toLowerCase();
}

export const ARGON2 = { m_kib: 65536, t: 3, p: 1, len: 32 } as const;

/** rooms.rs `effective_gk`: the account's key stands in for the global key,
 *  and the room word stretches it. */
export async function effectiveGk(gk: Uint8Array, word: string | null): Promise<Uint8Array> {
  const w = word == null ? "" : normalizeWord(word);
  if (w === "") return gk;
  const salt = sha256(concat(utf8("OH1-pass-v2|"), gk, utf8(w)));
  return argon2id({
    password: utf8(w),
    salt,
    parallelism: ARGON2.p,
    iterations: ARGON2.t,
    memorySize: ARGON2.m_kib,
    hashLength: ARGON2.len,
    outputType: "binary",
  });
}

/** rooms.rs `global_room_hex`: the first 16 bytes of a SHA-256, as 32 hex. */
export function globalRoomHex(gk: Uint8Array): string {
  return hex(sha256(concat(utf8("OH1-room-v1|"), gk))).slice(0, 32);
}

/// rooms.rs `dm_hex()`: the deterministic room id of a pair — both sides
/// compute it from the two peer ids in sorted order, truncated to 16 bytes.
export function dmRoomHex(egk: Uint8Array, a: string, b: string): string {
  const [x, y] = a < b ? [a, b] : [b, a];
  return hex(sha256(concat(utf8("OH1-dm-v1|"), egk, utf8(x), utf8("|"), utf8(y))).subarray(0, 16));
}

const hkdf32 = (ikm: Uint8Array, salt: Uint8Array, info: Uint8Array): Uint8Array =>
  hkdf(sha256, ikm, salt, info, 32);

/** crypto.rs `admission_proof`: HKDF-SHA256(GK, salt=[], "adm"|peer|nonce). */
export function admissionProof(gk: Uint8Array, proverId: string, nonce: Uint8Array): Uint8Array {
  return hkdf32(gk, new Uint8Array(0), concat(utf8("adm"), utf8(proverId), nonce));
}

export const KIND = {
  chat: utf8("chat\0\0\0\0"),
  rotate: utf8("rotate\0\0"),
  members: utf8("members\0"),
  clear: utf8("clear\0\0\0"),
  gkDeliv: utf8("gk-deliv"),
} as const;

export type FrameKind = (typeof KIND)[keyof typeof KIND];

function aad(kind: Uint8Array, room: Uint8Array, epoch: number, sender: string, seq: number): Uint8Array {
  return concat(utf8("OH1"), kind, room, u64le(epoch), utf8(sender), u64le(seq));
}

/** crypto.rs `seal_room_key`: the delivery keystream is bound to (GK, room,
 *  epoch, recipient), so no two delivery targets share cipher output. */
export function sealRoomKey(
  gk: Uint8Array,
  roomId: Uint8Array,
  epoch: number,
  recipient: string,
  key: Uint8Array,
): Uint8Array {
  const info = concat(utf8("gk-deliv-v2|"), u64le(epoch), utf8(recipient));
  const nonce = hkdf32(gk, roomId, concat(info, utf8("|n"))).subarray(0, 24);
  const cipherKey = hkdf32(gk, roomId, concat(info, utf8("|k")));
  return xchacha20poly1305(cipherKey, nonce, aad(KIND.gkDeliv, roomId, epoch, recipient, 0)).encrypt(key);
}

export function openRoomKey(
  gk: Uint8Array,
  roomId: Uint8Array,
  epoch: number,
  recipient: string,
  ct: Uint8Array,
): Uint8Array {
  const info = concat(utf8("gk-deliv-v2|"), u64le(epoch), utf8(recipient));
  const nonce = hkdf32(gk, roomId, concat(info, utf8("|n"))).subarray(0, 24);
  const cipherKey = hkdf32(gk, roomId, concat(info, utf8("|k")));
  return xchacha20poly1305(cipherKey, nonce, aad(KIND.gkDeliv, roomId, epoch, recipient, 0)).decrypt(ct);
}

// ----------------------------------------------------------- sealed frames

const PAD_BUCKETS = [128, 256, 512, 1024, 2048, 4096, 8192, 16384];

/** [len:4 LE][body][zeros] to the next size bucket (crypto.rs `pad`). */
function pad(body: Uint8Array): Uint8Array {
  const real = 4 + body.length;
  const target = PAD_BUCKETS.find((b) => b >= real) ?? Math.ceil(real / 16384) * 16384;
  const out = new Uint8Array(target);
  new DataView(out.buffer).setUint32(0, body.length, true);
  out.set(body, 4);
  return out;
}

/** The body back out of a padded plaintext, with crypto.rs `unpad`'s own two
 *  refusals (the portal's reader clamps where the core stops): a padded
 *  text shorter than its length prefix, or a length past the end. */
function unpad(padded: Uint8Array): Uint8Array {
  if (padded.length < 4) throw new Error("short pad");
  const len = new DataView(padded.buffer, padded.byteOffset, padded.byteLength).getUint32(0, true);
  if (len > padded.length - 4) throw new Error("pad length out of range");
  return padded.subarray(4, 4 + len);
}

export interface Sealed {
  room_id_hex: string;
  epoch: number;
  sender: string;
  seq: number;
  nonce_b64: string;
  ct_b64: string;
}

export class RoomCrypto {
  constructor(
    public roomId: Uint8Array,
    public epoch: number,
    public key: Uint8Array,
  ) {}

  get roomHex(): string {
    return hex(this.roomId);
  }

  private messageKey(sender: string, seq: number, kind: Uint8Array): Uint8Array {
    return hkdf32(this.key, concat(this.roomId, u64le(this.epoch)), concat(kind, utf8(sender), u64le(seq)));
  }

  seal(sender: string, seq: number, kind: Uint8Array, plaintext: Uint8Array): Sealed {
    const mk = this.messageKey(sender, seq, kind);
    const nonce = crypto.getRandomValues(new Uint8Array(24));
    const ct = xchacha20poly1305(mk, nonce, aad(kind, this.roomId, this.epoch, sender, seq)).encrypt(
      pad(plaintext),
    );
    return { room_id_hex: this.roomHex, epoch: this.epoch, sender, seq, nonce_b64: b64(nonce), ct_b64: b64(ct) };
  }

  /** Throws on anything that is not a frame of this room, epoch and key. */
  open(frame: Sealed, kind: Uint8Array): Uint8Array {
    if (frame.room_id_hex !== this.roomHex) throw new Error("frame belongs to a different room");
    if (frame.epoch !== this.epoch) throw new Error(`frame epoch ${frame.epoch} != current ${this.epoch}`);
    // Frame headers are peer-supplied JSON before they reach this point.
    // A string seq would silently coerce to zero bytes in u64le() (MAC
    // still verifies), then ride into DOM attributes — reject the shape
    // here so every caller gets a typed header or a throw.
    if (
      typeof frame.seq !== "number" ||
      !Number.isSafeInteger(frame.seq) ||
      frame.seq < 0 ||
      typeof frame.sender !== "string" ||
      !frame.sender.length ||
      frame.sender.length > 64
    ) {
      throw new Error("bad frame header");
    }
    const mk = this.messageKey(frame.sender, frame.seq, kind);
    const nonce = unb64(frame.nonce_b64);
    const ct = unb64(frame.ct_b64);
    const padded = xchacha20poly1305(mk, nonce, aad(kind, this.roomId, this.epoch, frame.sender, frame.seq)).decrypt(
      ct,
    );
    return unpad(padded);
  }

  /** crypto.rs `apply_rotation`: only the epoch that follows this one. */
  applyRotation(secret: { next_epoch: number; next_key_b64: string }): void {
    const key = unb64Exact(secret.next_key_b64, 32);
    if (secret.next_epoch !== this.epoch + 1 || !key) throw new Error("rotation does not follow");
    this.epoch = secret.next_epoch;
    this.key = key;
  }
}

export interface RotationSecret {
  room_id_hex: string;
  next_epoch: number;
  next_key_b64: string;
}

// ------------------------------------------------------------- envelopes

export interface MemberInfo {
  peer: string;
  name: string;
}

/** The fields of each variant of rooms.rs `Envelope`. */
export interface JoinBody {
  room_id_hex: string;
  guest_id: string;
  guest_nonce_b64: string;
  guest_proof_b64: string;
  name: string;
  /** `Option<JoinVoucher>`: written `null` where there is none. */
  voucher: JoinVoucher | null;
}
export interface KeyDeliveryBody {
  room_id_hex: string;
  epoch: number;
  key_ct_b64: string;
  members: MemberInfo[];
}
export interface DmInviteBody {
  room_id_hex: string;
  key_ct_b64: string;
}

/** rooms.rs `Envelope` — externally tagged, exactly as serde writes it. */
export type Envelope =
  | { Join: JoinBody }
  | { KeyDelivery: KeyDeliveryBody }
  | { Members: { frame: Sealed } }
  | { Chat: { frame: Sealed } }
  | { DmInvite: DmInviteBody }
  | { Rotate: { frame: Sealed } }
  | { Clear: { frame: Sealed } }
  | { Leave: { room_id_hex: string } }
  | { Ack: null }
  | { Error: { message: string } };

/** rooms.rs `JoinVoucher`: the joiner's key (its 32 raw bytes, base64) and
 *  that key's signature over `joinVoucherMessage` (base64). */
export interface JoinVoucher {
  device_pub_key_b64: string;
  sig_b64: string;
}

export const JOIN_REFUSED = "join refused";

/** rooms.rs `join_voucher_message`: what a join voucher signs — this join's
 *  room, guest and nonce, so a voucher cannot be moved to another join. */
export function joinVoucherMessage(roomHex: string, guestId: string, guestNonceB64: string): Uint8Array {
  return utf8(`OH1-join-voucher-v1|${roomHex}|${guestId}|${guestNonceB64}`);
}

export type SignFn = (message: Uint8Array) => Uint8Array;

/** A guest's Join with a fresh GK proof (rooms.rs `join_envelope`). The
 *  voucher is signed by the joiner's own key — `voucherPublicKey` is that
 *  key's 32 raw bytes; the host admits the joiner only if its shell knows
 *  that key as one of the account's (human_chat.rs `join_gate`). The
 *  portal's `beats` flag is left out: a browser sends no liveness beat, and
 *  a host prunes only the members that announced they would. */
export function buildJoin(
  roomHex: string,
  peerId: string,
  name: string,
  gk: Uint8Array,
  voucherPublicKey: Uint8Array,
  signVoucher: SignFn,
): { Join: JoinBody } {
  const nonce = crypto.getRandomValues(new Uint8Array(16));
  const proof = admissionProof(gk, peerId, nonce);
  const guest_nonce_b64 = b64(nonce);
  const voucher: JoinVoucher = {
    device_pub_key_b64: b64(voucherPublicKey),
    sig_b64: b64(signVoucher(joinVoucherMessage(roomHex, peerId, guest_nonce_b64))),
  };
  return {
    Join: {
      room_id_hex: roomHex,
      guest_id: peerId,
      guest_nonce_b64,
      guest_proof_b64: b64(proof),
      name,
      voucher,
    },
  };
}

/** rooms.rs `sanitize_name`: display names are trimmed, 32 characters at
 *  most, and carry no control characters. */
export function sanitizeName(name: string): string {
  return Array.from(name)
    .filter((c) => {
      const code = c.codePointAt(0)!;
      // Rust's char::is_control: the C0 and C1 ranges (plus, for Rust, nothing else).
      return !(code < 0x20 || (code >= 0x7f && code < 0xa0));
    })
    .slice(0, 32)
    .join("")
    .trim();
}

// ------------------------------------------------------- reading envelopes

const asObject = (v: unknown): Record<string, unknown> | null =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const asString = (v: unknown): string | null => (typeof v === "string" ? v : null);
const asU64 = (v: unknown): number | null =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;

function parseSealed(v: unknown): Sealed | null {
  const o = asObject(v);
  if (!o) return null;
  const room_id_hex = asString(o.room_id_hex);
  const epoch = asU64(o.epoch);
  const sender = asString(o.sender);
  const seq = asU64(o.seq);
  const nonce_b64 = asString(o.nonce_b64);
  const ct_b64 = asString(o.ct_b64);
  if (room_id_hex === null || epoch === null || sender === null || seq === null || nonce_b64 === null || ct_b64 === null) {
    return null;
  }
  return { room_id_hex, epoch, sender, seq, nonce_b64, ct_b64 };
}

function parseMembers(v: unknown): MemberInfo[] | null {
  if (!Array.isArray(v)) return null;
  const out: MemberInfo[] = [];
  for (const entry of v) {
    const o = asObject(entry);
    const peer = o ? asString(o.peer) : null;
    const name = o ? asString(o.name) : null;
    if (peer === null || name === null) return null;
    out.push({ peer, name });
  }
  return out;
}

function parseJoinVoucher(v: unknown): JoinVoucher | null | undefined {
  if (v === null || v === undefined) return null;
  const o = asObject(v);
  if (!o) return undefined;
  const device_pub_key_b64 = asString(o.device_pub_key_b64);
  const sig_b64 = asString(o.sig_b64);
  if (device_pub_key_b64 === null || sig_b64 === null) return undefined;
  return { device_pub_key_b64, sig_b64 };
}

/** NEW (not the portal's): read an envelope out of untrusted JSON the way
 *  serde reads rooms.rs `Envelope` — one variant key, every required field
 *  of its type (a `u64` is a safe non-negative integer), fields serde does
 *  not know ignored as serde ignores them (`beats`, a portal invite's
 *  `frame`). Null for anything serde would refuse; the caller drops the
 *  item, as the core's drain does. */
export function parseEnvelope(value: unknown): Envelope | null {
  // A computer's Rust writes Ack — the one variant that carries nothing —
  // as serde writes a unit variant: the bare string "Ack". It reads that
  // and the {"Ack":null} a browser writes; so does this, so a computer's
  // Ack is not dropped (0.22.0, the computers' half of the browser client).
  if (value === "Ack") return { Ack: null };
  const o = asObject(value);
  if (!o) return null;
  const keys = Object.keys(o);
  if (keys.length !== 1) return null;
  const key = keys[0]!;
  const inner = o[key];
  switch (key) {
    case "Join": {
      const j = asObject(inner);
      if (!j) return null;
      const room_id_hex = asString(j.room_id_hex);
      const guest_id = asString(j.guest_id);
      const guest_nonce_b64 = asString(j.guest_nonce_b64);
      const guest_proof_b64 = asString(j.guest_proof_b64);
      const name = asString(j.name);
      const voucher = parseJoinVoucher(j.voucher);
      if (voucher === undefined) return null;
      if (room_id_hex === null || guest_id === null || guest_nonce_b64 === null || guest_proof_b64 === null || name === null) {
        return null;
      }
      return { Join: { room_id_hex, guest_id, guest_nonce_b64, guest_proof_b64, name, voucher } };
    }
    case "KeyDelivery": {
      const k = asObject(inner);
      if (!k) return null;
      const room_id_hex = asString(k.room_id_hex);
      const epoch = asU64(k.epoch);
      const key_ct_b64 = asString(k.key_ct_b64);
      const members = parseMembers(k.members);
      if (room_id_hex === null || epoch === null || key_ct_b64 === null || members === null) return null;
      return { KeyDelivery: { room_id_hex, epoch, key_ct_b64, members } };
    }
    case "Members":
    case "Chat":
    case "Rotate":
    case "Clear": {
      const c = asObject(inner);
      const frame = c ? parseSealed(c.frame) : null;
      if (!frame) return null;
      // One branch per variant: the variant is fixed by the case, never by
      // a computed key.
      switch (key) {
        case "Members":
          return { Members: { frame } };
        case "Chat":
          return { Chat: { frame } };
        case "Rotate":
          return { Rotate: { frame } };
        default:
          return { Clear: { frame } };
      }
    }
    case "DmInvite": {
      const d = asObject(inner);
      if (!d) return null;
      const room_id_hex = asString(d.room_id_hex);
      const key_ct_b64 = asString(d.key_ct_b64);
      return room_id_hex === null || key_ct_b64 === null ? null : { DmInvite: { room_id_hex, key_ct_b64 } };
    }
    case "Leave": {
      const l = asObject(inner);
      const room_id_hex = l ? asString(l.room_id_hex) : null;
      return room_id_hex === null ? null : { Leave: { room_id_hex } };
    }
    case "Ack":
      return inner === null || inner === undefined ? { Ack: null } : null;
    case "Error": {
      const e = asObject(inner);
      const message = e ? asString(e.message) : null;
      return message === null ? null : { Error: { message } };
    }
    default:
      return null;
  }
}

/** Which variant an envelope is — the one key of its object. */
export function envelopeKind(env: Envelope): string {
  return Object.keys(env)[0]!;
}

// ------------------------------------------------------------ hub client

/** One queued envelope of the site's mailbox (hub.rs `MailItem`): an opaque,
 *  end-to-end sealed Envelope JSON plus the sender's signature. */
export interface MailItem {
  to: string;
  from: string;
  public_key_b64: string;
  env_json: string;
  ts_ms: number;
  sig_b64: string;
}

export type Signer = { peerId: string; publicKeyB64: string; sign: SignFn };

/** NEW (not the portal's): the shape of every item of a drain answer, read
 *  before any byte of one is verified (hub-schemas.ts `HubMailItem`'s
 *  shape). An answer that is not this is not a list of items at all. */
export function parseMailItems(value: unknown): MailItem[] {
  const o = asObject(value);
  if (!o || !Array.isArray(o.items)) return [];
  const out: MailItem[] = [];
  for (const entry of o.items.slice(0, MAIL_ITEMS_MAX)) {
    const m = asObject(entry);
    if (!m) return [];
    const to = asString(m.to);
    const from = asString(m.from);
    const public_key_b64 = asString(m.public_key_b64);
    const env_json = asString(m.env_json);
    const ts_ms = asU64(m.ts_ms);
    const sig_b64 = asString(m.sig_b64);
    if (to === null || from === null || public_key_b64 === null || env_json === null || ts_ms === null || sig_b64 === null) {
      return [];
    }
    out.push({ to, from, public_key_b64, env_json, ts_ms, sig_b64 });
  }
  return out;
}

export const mailCanonical = (from: string, to: string, ts: number, envJson: string): Uint8Array =>
  utf8(`OH1-mail-v1|${from}|${to}|${ts}|${envJson}`);
export const drainCanonical = (peer: string, ts: number): Uint8Array => utf8(`OH1-drain-v1|${peer}|${ts}`);
export const regCanonical = (peer: string, pub: string, addrs: string[], ts: number): Uint8Array =>
  utf8(`OH1-reg|${peer}|${pub}|${addrs.join(",")}|${ts}`);

/** The hub's own bounds (hub-schemas.ts): one push carries 1..16 items. */
export const HUB_INBOX_BATCH_MAX = 16;

/** What one drain takes in (net.rs `drain_mailbox`, pin deviation #11): only
 *  what is addressed to this node, this many items, each this large. */
export const MAIL_ITEMS_MAX = 64;
export const MAIL_ITEM_MAX_JSON = 70 * 1024;

/** The largest direct-message frame the core opens (rooms.rs
 *  `DM_FRAME_MAX_B64`), as base64. */
export const DM_FRAME_MAX_B64 = 64 * 1024;

/** One mailbox item, fully signed (hub.rs `mail_push_many`'s shape). */
export function mailItem(signer: Signer, to: string, env: Envelope, ts: number): MailItem {
  const env_json = JSON.stringify(env);
  return {
    to,
    from: signer.peerId,
    public_key_b64: signer.publicKeyB64,
    env_json,
    ts_ms: ts,
    sig_b64: b64(signer.sign(mailCanonical(signer.peerId, to, ts, env_json))),
  };
}

/** The graceful-exit Leave, as one signed item the page ships at unload
 *  time with sendBeacon (the portal's `leaveOnce`): a plain fetch is killed
 *  mid-flight then, a beacon is not. The inbox takes POST, and the signature
 *  covers the exact `env_json`, so the hub stores it like any other mail. */
export function leaveMailItem(signer: Signer, to: string, roomHex: string, ts: number): MailItem {
  return mailItem(signer, to, { Leave: { room_id_hex: roomHex } }, ts);
}

/** hub.rs `verify_mail_item`, as the portal's: the signature must verify
 *  under the included libp2p public key, and that key must derive exactly
 *  the claimed sender — the site is untrusted storage, so its own check is
 *  not taken for it. Returns the verified sender; throws on anything else. */
export function verifyMailItem(item: MailItem): string {
  const pub = ed25519RawFromProtobuf(unb64(item.public_key_b64));
  if (peerIdFromPublic(pub) !== item.from) throw new Error("mail item: key does not derive sender");
  const sig = unb64(item.sig_b64);
  if (!ed25519Verify(sig, mailCanonical(item.from, item.to, item.ts_ms, item.env_json), pub)) {
    throw new Error("mail item: signature verification failed");
  }
  return item.from;
}

/** What the hub answered a signed request. `status` 0: nothing came back.
 *  `retryAfterMs`: on a refusal, how long the hub asked to be left alone —
 *  its `Retry-After` header, in ms from the answer; null: it said nothing of
 *  the kind, or it answered 200. The node never asks sooner than it says. */
export interface HubAnswer {
  status: number;
  retryAfterMs: number | null;
}

/** A drain's answer. `clockOff`: the hub refused the drain's timestamp — it
 *  takes a minute's difference from its own clock at the most, so the
 *  device's clock is off, and no retry with the same clock will do. */
export interface DrainAnswer extends HubAnswer {
  items: MailItem[];
  clockOff?: boolean;
}

/** The transport the node talks to the hub through (the real one is `Hub`;
 *  tests have a fake). A status of `0` is of its own: no answer came back. */
export interface HubTransport {
  reg(peerId: string, pubB64: string, sign: SignFn): Promise<HubAnswer>;
  mailPush(peerId: string, pubB64: string, sign: SignFn, items: MailItem[]): Promise<HubAnswer>;
  mailDrain(peerId: string, sign: SignFn): Promise<DrainAnswer>;
  /** The site's own time, once one of its answers said it (its `Date`), else
   *  null — for what the node signs with a time the hub judges by ITS clock
   *  (a pushed item's: ±25 h there). The real transport has it; a fake may. */
  siteTime?(): number | null;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** This device's clock as the site's own sets it right. The site judges
 *  every timestamp a request is signed with against ITS clock (a drain's
 *  within a minute, a registration's within ten), and this device's may be
 *  off by more: how far the two are apart is read off the site's `Date` —
 *  every answer that carries one, and each time anew (HTTP dates name whole
 *  seconds: near enough) — and stamped on every request from then on. Until
 *  the site said, this device's clock stands as it is. */
export class SiteClock {
  /** The site's time minus this device's, in ms. */
  private skewMs = 0;
  private said = false;

  constructor(private readonly now: () => number) {}

  /** What a request is stamped with. */
  stamp(): number {
    return Math.floor(this.now()) + this.skewMs;
  }

  /** The site's time as known now; null until the site said it. */
  siteTime(): number | null {
    return this.said ? this.stamp() : null;
  }

  note(res: Response): void {
    try {
      const date = res.headers.get("date");
      if (date === null) return;
      const site = Date.parse(date);
      if (Number.isFinite(site)) {
        this.skewMs = site - Math.floor(this.now());
        this.said = true;
      }
    } catch {
      // A response whose headers cannot be read: this device's clock stands.
    }
  }
}

/** How long one hub call may take (hub.rs: ten seconds; a tab's network
 *  stack is slower to give up). */
const HUB_CALL_TIMEOUT_MS = 15_000;

/** How long a refusal's `Retry-After` is waited for at the most, whatever it
 *  says: the site sends none today, and a proxy's own (an hour, a
 *  maintenance window) must not park an open tab for that long. */
export const RETRY_AFTER_MAX_MS = 5 * 60_000;

/** A refusal's `Retry-After` (RFC 9110: so many seconds, or the time of day
 *  to wait for — read against the site's own time, as far as `clock` knows
 *  it), in ms from now, at the most `RETRY_AFTER_MAX_MS`. Null: no header, or
 *  one of neither shape. */
function retryAfterMs(res: Response, clock: SiteClock): number | null {
  let text: string | null;
  try {
    text = res.headers.get("retry-after");
  } catch {
    return null; // headers that cannot be read say nothing
  }
  if (text === null) return null;
  const value = text.trim();
  if (/^\d{1,9}$/.test(value)) return Math.min(Number(value) * 1000, RETRY_AFTER_MAX_MS);
  const until = Date.parse(value);
  return Number.isFinite(until) ? Math.min(Math.max(0, until - clock.stamp()), RETRY_AFTER_MAX_MS) : null;
}

/** The hub as this site mounts it (hub.rs paths): PUT /api/hub/reg,
 *  POST /api/hub/inbox, GET /api/hub/inbox/{peer}. `base` is empty for the
 *  page (same origin). A call that cannot complete — the network refused,
 *  or the timeout passed — is `0`, which the node treats as "not answered";
 *  every answer that did come back is its status, for the node to judge.
 *
 *  Every timestamp the hub judges by ITS clock is stamped on `clock`
 *  (SiteClock): a registration's (ten minutes), a drain's (one minute), and
 *  — through `siteTime`, by the node that signs the items — a pushed item's
 *  (25 hours). A drain the hub still refuses for its timestamp, the site's
 *  time applied, is answered `clockOff`: said as the clock's problem, not as
 *  "answered 400". A refusal's `Retry-After` travels in the answer
 *  (`retryAfterMs`): the node asks nothing sooner than it says. */
export class Hub implements HubTransport {
  private readonly clock: SiteClock;

  constructor(
    private base: string,
    private fetchImpl: FetchLike,
    /** The clock its requests are stamped with: the page's own. */
    now: () => number = () => Date.now(),
  ) {
    this.clock = new SiteClock(now);
  }

  private call(path: string, init: RequestInit): Promise<Response> {
    const signal = typeof AbortSignal !== "undefined" && "timeout" in AbortSignal ? AbortSignal.timeout(HUB_CALL_TIMEOUT_MS) : undefined;
    return this.fetchImpl(this.base + path, { ...init, cache: "no-store", ...(signal ? { signal } : {}) });
  }

  /** The call's answer, or null when none came back. */
  private async answer(path: string, init: RequestInit): Promise<Response | null> {
    try {
      const res = await this.call(path, init);
      this.clock.note(res);
      return res;
    } catch {
      // No answer at all (refused, offline, timed out): said as 0, and the
      // node counts it — nothing is swallowed.
      return null;
    }
  }

  /** The site's time, once it said it: what a pushed item is stamped with. */
  siteTime(): number | null {
    return this.clock.siteTime();
  }

  /** The answer as the node takes it: its status (0: none came back), and —
   *  refused — how long the hub asked to be left alone. */
  private took(res: Response | null): HubAnswer {
    if (res === null) return { status: 0, retryAfterMs: null };
    return { status: res.status, retryAfterMs: res.ok ? null : retryAfterMs(res, this.clock) };
  }

  /** Publish this peer (no addresses: a browser is mailbox-only). */
  async reg(peerId: string, pubB64: string, sign: SignFn): Promise<HubAnswer> {
    const ts = this.clock.stamp();
    const res = await this.answer("/api/hub/reg", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        peer_id: peerId,
        public_key_b64: pubB64,
        addrs: [],
        ts_ms: ts,
        sig_b64: b64(sign(regCanonical(peerId, pubB64, [], ts))),
      }),
    });
    return this.took(res);
  }

  /** Queue sealed envelopes — at most 16 in one push (the hub's cap). */
  async mailPush(peerId: string, pubB64: string, sign: SignFn, items: MailItem[]): Promise<HubAnswer> {
    if (items.length < 1 || items.length > HUB_INBOX_BATCH_MAX) throw new Error("a mail push carries 1..16 items");
    const res = await this.answer("/api/hub/inbox", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ items }),
    });
    return this.took(res);
  }

  /** Drain this peer's own mailbox (signed, so only this peer can read it). */
  async mailDrain(peerId: string, sign: SignFn): Promise<DrainAnswer> {
    const ts = this.clock.stamp();
    const sig = b64(sign(drainCanonical(peerId, ts)));
    let res: Response | null;
    try {
      res = await this.answer(
        `/api/hub/inbox/${encodeURIComponent(peerId)}?ts_ms=${ts}&sig_b64=${encodeURIComponent(sig)}`,
        { method: "GET" },
      );
    } catch {
      res = null;
    }
    if (res === null) return { status: 0, retryAfterMs: null, items: [] };
    const { retryAfterMs } = this.took(res);
    // The one 400 a signed drain gets is its timestamp outside the hub's minute.
    if (res.status === 400) return { status: 400, retryAfterMs, items: [], clockOff: true };
    if (res.status !== 200) return { status: res.status, retryAfterMs, items: [] };
    try {
      const text = await res.text();
      // The answer is bounded before it is parsed (net.rs: 8 MiB), and read
      // item by item only in the shape the hub writes.
      if (text.length > 8 * 1024 * 1024) return { status: 0, retryAfterMs: null, items: [] };
      return { status: res.status, retryAfterMs: null, items: parseMailItems(JSON.parse(text)) };
    } catch {
      return { status: 0, retryAfterMs: null, items: [] };
    }
  }
}
