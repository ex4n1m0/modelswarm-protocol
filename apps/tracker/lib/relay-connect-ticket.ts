// Deeparzak relay CONNECT ticket — the DZT1 binary format (144 bytes),
// minted for a signed-in account machine at POST /api/v1/account/relay/ticket
// and verified by whoever holds the matching public half: the tracker (this
// file can check what it issued) and the standalone relay service, which
// keeps ONLY the public key — the signing seed lives solely in this server's
// environment.
//
// Wire layout (all integers little-endian; one fixed 144-byte frame):
//
//   offset  size  meaning
//   0       4     magic: ASCII "DZT1"
//   4       1     keyId (u8) — env RELAY_TICKET_KEY_ID when set, else 1
//   5       1     flags (u8) = 0
//   6       2     reserved = 0
//   8       16    account: first 16 bytes of SHA-256(UTF-8 account id string)
//   24      32    publicKey: the requesting installation's REGISTERED Ed25519
//                 key — the same key the MSP1 envelope verified against;
//                 never a key taken from any request body
//   56      8     expiresUnixMs (u64) = now + RELAY_CONNECT_TICKET_TTL_MS
//   64      16    nonce: 16 bytes from a cryptographically secure generator
//   80      64    Ed25519 signature over bytes [0..80) by
//                 RELAY_TICKET_PRIVATE_KEY (standard base64 of the raw
//                 32-byte seed; wrapped in PKCS8 DER for node:crypto)
//
// This is deliberately NOT the ADR-038 RelayAdmissionTicket
// (lib/relay-ticket.ts — canonical-JSON form minted at the peer heartbeat).
// The two share the "relay ticket" name and nothing else: DZT1 is the
// account-machine connect credential for the standalone relay behind Caddy.
//
// Configuration (read per request, never cached): RELAY_TICKET_PRIVATE_KEY,
// RELAY_URL (must be an https: origin — `allowInsecureLoopback` exists for
// tests only and no production call site passes it, so a production route
// can never emit a non-https relay address), and the optional
// RELAY_TICKET_KEY_ID (strict decimal, 0..255). Anything missing or
// malformed fails CLOSED: relayTicketConfigFromEnv reports the reason and
// the route answers 503 {"error":"relay-not-configured"} — the route can be
// deployed before the key is set and nothing else breaks. A malformed
// RELAY_TICKET_KEY_ID is treated the same way rather than silently falling
// back to keyId 1: the relay selects its verification key by this byte, and
// a silently substituted id would mint tickets verifiable under a key the
// tracker did not mean.
//
// The ticket is content-blind (ADR-001): the account appears only as a
// truncated SHA-256 digest, and nothing but the digest, the machine's
// already-public key, and a clock-derived expiry goes into the frame.

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  randomBytes,
  sign as ed25519Sign,
  verify as ed25519Verify,
} from "node:crypto";

// ---------------------------------------------------------------------------
// Frame geometry (exported so consumers parse by name, never by magic numbers)

export const TICKET_BYTES = 144;

export const MAGIC_OFFSET = 0;
export const MAGIC_LENGTH = 4;
export const KEY_ID_OFFSET = 4;
export const FLAGS_OFFSET = 5;
export const RESERVED_OFFSET = 6;
export const ACCOUNT_OFFSET = 8;
export const ACCOUNT_LENGTH = 16;
export const PUBLIC_KEY_OFFSET = 24;
export const PUBLIC_KEY_LENGTH = 32;
export const EXPIRES_OFFSET = 56;
export const NONCE_OFFSET = 64;
export const NONCE_LENGTH = 16;
export const SIGNATURE_OFFSET = 80;
export const SIGNATURE_LENGTH = 64;
/** Everything before the signature — exactly what the signature covers. */
export const SIGNED_BYTES = SIGNATURE_OFFSET; // 80

export const TICKET_MAGIC = "DZT1";
export const TICKET_FLAGS = 0;

/** Ten minutes, the frozen TTL of a connect ticket. */
export const RELAY_CONNECT_TICKET_TTL_MS = 600_000;

// Ed25519 keys arrive as raw 32-byte material; DER-wrap for node:crypto.
// PKCS8 seed prefix and SPKI public-key prefix for the Ed25519 OID
// 1.3.101.112 (2b6570).
const PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function privateKeyOf(seed: Uint8Array): ReturnType<typeof createPrivateKey> {
  return createPrivateKey({
    key: Buffer.concat([PKCS8_PREFIX, Buffer.from(seed)]),
    format: "der",
    type: "pkcs8",
  });
}

function publicKeyObjectOf(publicKey: Uint8Array): ReturnType<typeof createPublicKey> {
  return createPublicKey({
    key: Buffer.concat([SPKI_PREFIX, Buffer.from(publicKey)]),
    format: "der",
    type: "spki",
  });
}

// ---------------------------------------------------------------------------
// Account field

/** First 16 bytes of SHA-256 over the UTF-8 account id string, exactly as
 *  the database stores it (account_machines.user_id) — trimmed nowhere,
 *  lowercased nowhere. */
export function accountFieldOf(accountId: string): Uint8Array {
  return new Uint8Array(createHash("sha256").update(accountId, "utf8").digest().subarray(0, ACCOUNT_LENGTH));
}

// ---------------------------------------------------------------------------
// Relay origin (RELAY_URL)

export interface NormalizeRelayOriginOptions {
  /** TEST-ONLY escape: also accept http:// on the loopback hosts
   *  (localhost / 127.0.0.1 / [::1]). No production call site passes this,
   *  so production can never emit a non-https relay address. */
  allowInsecureLoopback?: boolean;
}

export type RelayOriginResult = { ok: true; origin: string } | { ok: false };

/** Validate RELAY_URL as an origin and return it in wire form (no trailing
 *  slash — URL.origin never carries one). An origin only: any path, query,
 *  hash, or userinfo is rejected rather than silently dropped, and the
 *  scheme must be https: unless the test-only loopback escape is on. */
export function normalizeRelayOrigin(
  value: string,
  opts: NormalizeRelayOriginOptions = {},
): RelayOriginResult {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { ok: false };
  }
  const isLoopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  const schemeOk = url.protocol === "https:" || (opts.allowInsecureLoopback === true && url.protocol === "http:" && isLoopback);
  if (!schemeOk) return { ok: false };
  // An origin, not a URL: nothing may hide beyond the authority.
  if ((url.pathname !== "" && url.pathname !== "/") || url.search !== "" || url.hash !== "" || url.username !== "" || url.password !== "") {
    return { ok: false };
  }
  return { ok: true, origin: url.origin };
}

// ---------------------------------------------------------------------------
// Configuration (env)

export interface RelayTicketConfig {
  /** Selector byte the relay keys its public half by. */
  keyId: number;
  /** Raw 32-byte Ed25519 seed (never leaves this process). */
  seed: Uint8Array;
  /** The relay's https origin, no trailing slash. */
  relay: string;
}

export type RelayTicketConfigResult =
  | { ok: true; config: RelayTicketConfig }
  | { ok: false; reason: "key_missing" | "key_malformed" | "relay_missing" | "relay_malformed" | "key_id_malformed" };

/** Standard-base64 shape gate: strict alphabet, padding only at the end.
 *  A value that merely decodes "some" bytes under Node's lenient decoder
 *  (embedded whitespace, base64url alphabet) must fail closed, not decode. */
const STANDARD_BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** Read + validate the relay-ticket configuration. Called per request with
 *  the default `env` (= process.env) so a deployment never serves with a
 *  stale snapshot, and tests can pass a literal object. Typed as a plain
 *  string record rather than NodeJS.ProcessEnv: the Next.js augmentation
 *  makes NODE_ENV required on ProcessEnv, which would reject test literals. */
export function relayTicketConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
  originOpts: NormalizeRelayOriginOptions = {},
): RelayTicketConfigResult {
  const keyText = env["RELAY_TICKET_PRIVATE_KEY"];
  if (keyText === undefined || keyText === "") return { ok: false, reason: "key_missing" };
  if (!STANDARD_BASE64.test(keyText)) return { ok: false, reason: "key_malformed" };
  const seed = Buffer.from(keyText, "base64");
  if (seed.length !== 32) return { ok: false, reason: "key_malformed" };

  const relayText = env["RELAY_URL"];
  if (relayText === undefined || relayText === "") return { ok: false, reason: "relay_missing" };
  const relay = normalizeRelayOrigin(relayText, originOpts);
  if (!relay.ok) return { ok: false, reason: "relay_malformed" };

  const keyIdText = env["RELAY_TICKET_KEY_ID"];
  let keyId = 1;
  if (keyIdText !== undefined && keyIdText !== "") {
    // Strict decimal 0..255, no signs, no leading zeros, no padding.
    if (!/^(0|[1-9][0-9]{0,2})$/.test(keyIdText)) return { ok: false, reason: "key_id_malformed" };
    const parsed = Number(keyIdText);
    if (parsed > 255) return { ok: false, reason: "key_id_malformed" };
    keyId = parsed;
  }

  return { ok: true, config: { keyId, seed: new Uint8Array(seed), relay: relay.origin } };
}

// ---------------------------------------------------------------------------
// Issuance

export interface IssueTicketInput {
  /** The account row's id EXACTLY as the database stores it (no trimming,
   *  no case changes) — hashed into the ticket, never carried in the clear. */
  accountId: string;
  /** The requesting installation's registered Ed25519 public key (raw 32
   *  bytes) — the one the MSP1 envelope verified against, read from the
   *  store, never from the request. */
  publicKey: Uint8Array;
  /** Selector byte for the signing key (u8, 0..255). */
  keyId: number;
  /** Raw 32-byte Ed25519 seed (RELAY_TICKET_PRIVATE_KEY). */
  seed: Uint8Array;
  /** The relay's https origin, no trailing slash (validated by
   *  normalizeRelayOrigin before this call). */
  relay: string;
  /** Issuance instant (epoch ms) — injectable for deterministic vectors. */
  nowMs: number;
  /** Defaults to the frozen 10-minute TTL. */
  ttlMs?: number;
  /** Defaults to node:crypto's CSPRNG; injectable for deterministic
   *  vectors (MUST return `n` bytes). */
  random?: (n: number) => Uint8Array;
}

export interface IssuedConnectTicket {
  /** The full 144-byte frame. */
  ticket: Uint8Array;
  /** Standard base64, with padding, of the frame — the wire form. */
  ticketBase64: string;
  /** Epoch ms expiry (what the route echoes as `expiresMs`). */
  expiresMs: number;
  /** The relay origin this ticket is good at. */
  relay: string;
}

/** Build + sign one connect ticket. Callers MUST pass `accountId` resolved
 *  from the authenticated session (store lookup by the envelope-verified
 *  installation) and `publicKey` read from the installation's registered
 *  row — never client input. */
export function issueTicket(input: IssueTicketInput): IssuedConnectTicket {
  const { accountId, publicKey, keyId, seed, relay, nowMs } = input;
  if (typeof accountId !== "string" || accountId.length === 0) {
    throw new TypeError("issueTicket: accountId must be a non-empty string");
  }
  if (publicKey.length !== PUBLIC_KEY_LENGTH) {
    throw new RangeError(`issueTicket: publicKey must be ${PUBLIC_KEY_LENGTH} bytes`);
  }
  if (seed.length !== 32) throw new RangeError("issueTicket: seed must be 32 bytes");
  if (!Number.isInteger(keyId) || keyId < 0 || keyId > 255) {
    throw new RangeError("issueTicket: keyId must be an integer 0..255");
  }
  if (!Number.isSafeInteger(nowMs)) throw new RangeError("issueTicket: nowMs must be a safe integer");
  const ttl = input.ttlMs ?? RELAY_CONNECT_TICKET_TTL_MS;
  if (!Number.isSafeInteger(ttl) || ttl <= 0) throw new RangeError("issueTicket: ttlMs must be a positive integer");
  const random = input.random ?? ((n: number) => new Uint8Array(randomBytes(n)));

  const expiresMs = nowMs + ttl;
  const ticket = Buffer.alloc(TICKET_BYTES, 0);
  ticket.write(TICKET_MAGIC, MAGIC_OFFSET, "ascii");
  ticket[KEY_ID_OFFSET] = keyId;
  ticket[FLAGS_OFFSET] = TICKET_FLAGS;
  // [6..8) reserved stays 0.
  Buffer.from(accountFieldOf(accountId)).copy(ticket, ACCOUNT_OFFSET);
  Buffer.from(publicKey).copy(ticket, PUBLIC_KEY_OFFSET);
  ticket.writeBigUInt64LE(BigInt(expiresMs), EXPIRES_OFFSET);
  Buffer.from(random(NONCE_LENGTH)).copy(ticket, NONCE_OFFSET);
  // Signature over bytes [0..80) only — the signature field itself is not
  // covered (and was zero-filled by alloc).
  const signature = ed25519Sign(null, ticket.subarray(0, SIGNED_BYTES), privateKeyOf(seed));
  signature.copy(ticket, SIGNATURE_OFFSET);

  return { ticket: new Uint8Array(ticket), ticketBase64: ticket.toString("base64"), expiresMs, relay };
}

// ---------------------------------------------------------------------------
// Verification

export type VerifyTicketFailure =
  | "length"
  | "magic"
  | "keyid"
  | "flags"
  | "reserved"
  | "signature"
  | "expired";

export type VerifyTicketResult =
  | {
      ok: true;
      keyId: number;
      /** The 16-byte truncated account digest (compare against
       *  accountFieldOf(expectedAccountId)). */
      account: Uint8Array;
      /** The installation public key carried in the frame. */
      publicKey: Uint8Array;
      expiresUnixMs: number;
      nonce: Uint8Array;
    }
  | { ok: false; reason: VerifyTicketFailure };

export interface VerifyTicketOptions {
  /** When given, the ticket's keyId byte must equal it — pass the key id
   *  the tracker issues under so a frame minted under another key is
   *  rejected before any crypto runs. Omitted (the relay's shape): the
   *  caller is assumed to have looked its key up BY the ticket's keyId. */
  expectedKeyId?: number;
}

/** Verify one 144-byte ticket frame with the public key for its keyId.
 *  Checks, in order: length 144, magic, keyId (when `expectedKeyId` is
 *  given), flags 0, reserved 0, signature over [0..80), expiry (a ticket is
 *  expired once `expiresUnixMs <= nowMs`). */
export function verifyTicket(
  ticketBytes: Uint8Array,
  publicKeyForKeyId: Uint8Array,
  nowMs: number,
  opts: VerifyTicketOptions = {},
): VerifyTicketResult {
  if (ticketBytes.length !== TICKET_BYTES) return { ok: false, reason: "length" };
  const t = Buffer.from(ticketBytes); // local copy; reads below are total
  if (t.subarray(MAGIC_OFFSET, MAGIC_OFFSET + MAGIC_LENGTH).toString("ascii") !== TICKET_MAGIC) {
    return { ok: false, reason: "magic" };
  }
  const keyId = t[KEY_ID_OFFSET]!;
  if (opts.expectedKeyId !== undefined && keyId !== opts.expectedKeyId) {
    return { ok: false, reason: "keyid" };
  }
  if (t[FLAGS_OFFSET] !== TICKET_FLAGS) return { ok: false, reason: "flags" };
  if (t[RESERVED_OFFSET] !== 0 || t[RESERVED_OFFSET + 1] !== 0) return { ok: false, reason: "reserved" };
  const signature = t.subarray(SIGNATURE_OFFSET, SIGNATURE_OFFSET + SIGNATURE_LENGTH);
  let signatureOk = false;
  try {
    signatureOk = ed25519Verify(null, t.subarray(0, SIGNED_BYTES), publicKeyObjectOf(publicKeyForKeyId), signature);
  } catch {
    signatureOk = false;
  }
  if (!signatureOk) return { ok: false, reason: "signature" };
  const expiresUnixMs = Number(t.readBigUInt64LE(EXPIRES_OFFSET));
  if (expiresUnixMs <= nowMs) return { ok: false, reason: "expired" };
  return {
    ok: true,
    keyId,
    account: new Uint8Array(t.subarray(ACCOUNT_OFFSET, ACCOUNT_OFFSET + ACCOUNT_LENGTH)),
    publicKey: new Uint8Array(t.subarray(PUBLIC_KEY_OFFSET, PUBLIC_KEY_OFFSET + PUBLIC_KEY_LENGTH)),
    expiresUnixMs,
    nonce: new Uint8Array(t.subarray(NONCE_OFFSET, NONCE_OFFSET + NONCE_LENGTH)),
  };
}
