// Deeparzak relay CONNECT ticket (DZT1, 144 bytes) — lib/relay-connect-ticket.ts.
//
// The shared vector below is THE cross-implementation contract: the relay
// service (a separate Node implementation of the same spec) pins the exact
// same bytes, so both sides must produce and accept this frame byte for
// byte. The expected values were computed from the spec alone with
// node:crypto (PKCS8-wrapped seed) — independent of this library — and are
// pinned here verbatim.
//
// Also pinned: the verify function's rejections (a flipped byte in each
// signed region, a wrong key id, non-zero flags, reserved noise, a short
// frame, an expired frame, a foreign verify key), the https-only relay
// origin rule (with the test-only loopback escape), and the fail-closed env
// configuration parsing.

import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { publicKeyOf } from "@/lib/crypto";
import {
  ACCOUNT_OFFSET,
  EXPIRES_OFFSET,
  KEY_ID_OFFSET,
  NONCE_OFFSET,
  PUBLIC_KEY_OFFSET,
  RELAY_CONNECT_TICKET_TTL_MS,
  SIGNATURE_OFFSET,
  SIGNED_BYTES,
  TICKET_BYTES,
  TICKET_MAGIC,
  accountFieldOf,
  issueTicket,
  normalizeRelayOrigin,
  relayTicketConfigFromEnv,
  verifyTicket,
} from "@/lib/relay-connect-ticket";

// ---------------------------------------------------------------------------
// The shared test vector (the relay service pins the same values)

const SEED_HEX = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";
const VECTOR_KEY_ID = 1;
const VECTOR_ACCOUNT_ID = "acct_test_vector";
const VECTOR_PUBLIC_KEY = new Uint8Array(32).fill(0x11);
const VECTOR_EXPIRES = 1_700_000_000_000;
const VECTOR_NONCE = new Uint8Array([0x20, 0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x29, 0x2a, 0x2b, 0x2c, 0x2d, 0x2e, 0x2f]);

// Computed from the spec with node:crypto alone — pinned, never derived.
const EXPECTED_PUBLIC_KEY_HEX = "1111111111111111111111111111111111111111111111111111111111111111";
const EXPECTED_PUBLIC_KEY_BASE64 = "ERERERERERERERERERERERERERERERERERERERERERE=";
const EXPECTED_ACCOUNT_HEX = "7e35eda305ad50f3c7afd59b61533c53";
const EXPECTED_SIGNATURE_HEX =
  "909ba04abde0600c920a32234b6034c15098eb4c758450e6d5aca05afd317e816d7abf7cb979619420729ff9b0e5b8f8668f3d865566c10be83e2b15c745cb0c";
const EXPECTED_TICKET_BASE64 =
  "RFpUMQEAAAB+Ne2jBa1Q88ev1ZthUzxTEREREREREREREREREREREREREREREREREREREREREREAaOXPiwEAACAhIiMkJSYnKCkqKywtLi+Qm6BKveBgDJIKMiNLYDTBUJjrTHWEUObVrKBa/TF+gW16v3y5eWGUIHKf+bDluPhmjz2GVWbBC+g+KxXHRcsM";
// The public half OF THE SIGNING SEED — the key a verifier looks up by the
// ticket's keyId. Deliberately unrelated to the frame's publicKey FIELD
// (which carries the machine's key, 0x11 filler here): the tracker signs
// with its environment seed, and a verifier must use that seed's public
// half, not the frame's machine key.
const EXPECTED_VERIFY_KEY_HEX = "03a107bff3ce10be1d70dd18e74bc09967e4d6309ba50d5f1ddc8664125531b8";
const EXPECTED_VERIFY_KEY_BASE64 = "A6EHv/POEL4dcN0Y50vAmWfk1jCbpQ1fHdyGZBJVMbg=";

const VECTOR_SEED = new Uint8Array(Buffer.from(SEED_HEX, "hex"));
/** The verify key for every frame this seed signed. */
const VECTOR_VERIFY_KEY = new Uint8Array(Buffer.from(EXPECTED_VERIFY_KEY_HEX, "hex"));
const deterministicRandom = () => () => new Uint8Array(VECTOR_NONCE);

/** Issue the shared vector frame: expiry pinned, nonce pinned, keyId 1. */
function vectorTicket(): Uint8Array {
  return issueTicket({
    accountId: VECTOR_ACCOUNT_ID,
    publicKey: VECTOR_PUBLIC_KEY,
    keyId: VECTOR_KEY_ID,
    seed: VECTOR_SEED,
    relay: "https://relay.example.com",
    nowMs: VECTOR_EXPIRES - RELAY_CONNECT_TICKET_TTL_MS,
    random: deterministicRandom(),
  }).ticket;
}

describe("relay connect ticket — the shared DZT1 vector", () => {
  it("issues the pinned frame byte for byte (magic, keyId, flags, reserved, account, publicKey, expiry, nonce, signature)", () => {
    const issued = issueTicket({
      accountId: VECTOR_ACCOUNT_ID,
      publicKey: VECTOR_PUBLIC_KEY,
      keyId: VECTOR_KEY_ID,
      seed: VECTOR_SEED,
      relay: "https://relay.example.com",
      nowMs: VECTOR_EXPIRES - RELAY_CONNECT_TICKET_TTL_MS,
      random: deterministicRandom(),
    });

    expect(issued.expiresMs).toBe(VECTOR_EXPIRES);
    expect(issued.relay).toBe("https://relay.example.com");
    const t = Buffer.from(issued.ticket);
    expect(t.length).toBe(TICKET_BYTES);
    expect(t.subarray(0, 4).toString("ascii")).toBe(TICKET_MAGIC);
    expect(t[KEY_ID_OFFSET]).toBe(1);
    expect(t[4 + 1]).toBe(0); // flags
    expect(t.subarray(6, 8).toString("hex")).toBe("0000"); // reserved
    expect(t.subarray(ACCOUNT_OFFSET, ACCOUNT_OFFSET + 16).toString("hex")).toBe(EXPECTED_ACCOUNT_HEX);
    expect(t.subarray(PUBLIC_KEY_OFFSET, PUBLIC_KEY_OFFSET + 32).toString("hex")).toBe(EXPECTED_PUBLIC_KEY_HEX);
    expect(t.readBigUInt64LE(EXPIRES_OFFSET)).toBe(BigInt(VECTOR_EXPIRES));
    expect(t.subarray(NONCE_OFFSET, NONCE_OFFSET + 16).toString("hex")).toBe("202122232425262728292a2b2c2d2e2f");
    expect(t.subarray(SIGNATURE_OFFSET).toString("hex")).toBe(EXPECTED_SIGNATURE_HEX);

    // The frame's wire form: standard base64, with padding.
    expect(issued.ticketBase64).toBe(EXPECTED_TICKET_BASE64);
    expect(Buffer.from(issued.ticketBase64, "base64").length).toBe(TICKET_BYTES);
  });

  it("the vector's public key matches its pinned base64 and hex forms", () => {
    const buf = Buffer.from(VECTOR_PUBLIC_KEY);
    expect(buf.toString("hex")).toBe(EXPECTED_PUBLIC_KEY_HEX);
    expect(buf.toString("base64")).toBe(EXPECTED_PUBLIC_KEY_BASE64);
    expect(EXPECTED_PUBLIC_KEY_BASE64.endsWith("="), "pinned base64 is padded").toBe(true);
  });

  it("the account field is the first 16 bytes of SHA-256 over the exact account id string", () => {
    expect(Buffer.from(accountFieldOf(VECTOR_ACCOUNT_ID)).toString("hex")).toBe(EXPECTED_ACCOUNT_HEX);
    expect(Buffer.from(accountFieldOf(VECTOR_ACCOUNT_ID)).toString("hex")).toBe(
      createHash("sha256").update(VECTOR_ACCOUNT_ID, "utf8").digest().subarray(0, 16).toString("hex"),
    );
    // Case- and whitespace-sensitive: hashed exactly as stored, never normalized.
    expect(Buffer.from(accountFieldOf("ACCT_TEST_VECTOR")).toString("hex")).not.toBe(EXPECTED_ACCOUNT_HEX);
  });

  it("verifyTicket accepts the vector frame and reads its fields back", () => {
    // Cross-implementation parity: the tracker's @noble derivation of the
    // signing seed's public half equals the node:crypto-derived pinned key.
    expect(Buffer.from(publicKeyOf(VECTOR_SEED)).toString("hex")).toBe(EXPECTED_VERIFY_KEY_HEX);
    expect(Buffer.from(VECTOR_VERIFY_KEY).toString("base64")).toBe(EXPECTED_VERIFY_KEY_BASE64);

    const t = vectorTicket();
    const result = verifyTicket(t, VECTOR_VERIFY_KEY, VECTOR_EXPIRES - 1, { expectedKeyId: VECTOR_KEY_ID });
    expect(result.ok).toBe(true);
    if (!result.ok) return; // narrowing
    expect(result.keyId).toBe(1);
    expect(Buffer.from(result.account).toString("hex")).toBe(EXPECTED_ACCOUNT_HEX);
    expect(Buffer.from(result.publicKey).toString("hex")).toBe(EXPECTED_PUBLIC_KEY_HEX);
    expect(result.expiresUnixMs).toBe(VECTOR_EXPIRES);
    expect(Buffer.from(result.nonce).toString("hex")).toBe("202122232425262728292a2b2c2d2e2f");
  });

  it("expiry is inclusive-hard: valid one ms before, expired at the boundary and after", () => {
    const t = vectorTicket();
    expect(verifyTicket(t, VECTOR_VERIFY_KEY, VECTOR_EXPIRES - 1).ok).toBe(true);
    expect(verifyTicket(t, VECTOR_VERIFY_KEY, VECTOR_EXPIRES)).toEqual({ ok: false, reason: "expired" });
    expect(verifyTicket(t, VECTOR_VERIFY_KEY, VECTOR_EXPIRES + 1).ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// verifyTicket rejections

/** A copy of `t` with byte `at` flipped by xor 0xff (never a plain 0x01 that
 *  could collide with the original byte). */
function flipped(t: Uint8Array, at: number): Uint8Array {
  const copy = Buffer.from(t);
  copy[at] = copy[at]! ^ 0xff;
  return new Uint8Array(copy);
}

describe("relay connect ticket — verifyTicket rejections", () => {
  const t = vectorTicket();

  it("rejects a foreign verify key (anything but the signing seed's public half)", () => {
    // The frame's machine key is NOT the signing key — verifying with it,
    // as a confused consumer might, fails the signature.
    expect(verifyTicket(t, VECTOR_PUBLIC_KEY, VECTOR_EXPIRES - 1)).toEqual({ ok: false, reason: "signature" });
  });

  it("rejects a flipped byte in the account region", () => {
    expect(verifyTicket(flipped(t, ACCOUNT_OFFSET + 5), VECTOR_VERIFY_KEY, VECTOR_EXPIRES - 1)).toEqual({
      ok: false,
      reason: "signature",
    });
  });

  it("rejects a flipped byte in the publicKey region", () => {
    expect(verifyTicket(flipped(t, PUBLIC_KEY_OFFSET + 17), VECTOR_VERIFY_KEY, VECTOR_EXPIRES - 1)).toEqual({
      ok: false,
      reason: "signature",
    });
  });

  it("rejects a flipped byte in the expires region", () => {
    expect(verifyTicket(flipped(t, EXPIRES_OFFSET + 2), VECTOR_VERIFY_KEY, VECTOR_EXPIRES - 1)).toEqual({
      ok: false,
      reason: "signature",
    });
  });

  it("rejects a flipped byte in the signature region", () => {
    expect(verifyTicket(flipped(t, SIGNATURE_OFFSET + 31), VECTOR_VERIFY_KEY, VECTOR_EXPIRES - 1)).toEqual({
      ok: false,
      reason: "signature",
    });
  });

  it("rejects a wrong key id when the caller pins the expected one", () => {
    const otherKey = issueTicket({
      accountId: VECTOR_ACCOUNT_ID,
      publicKey: VECTOR_PUBLIC_KEY,
      keyId: 2,
      seed: VECTOR_SEED,
      relay: "https://relay.example.com",
      nowMs: VECTOR_EXPIRES - RELAY_CONNECT_TICKET_TTL_MS,
      random: deterministicRandom(),
    }).ticket;
    // Same signing seed, so the signature is fine — the id byte is what fails.
    expect(verifyTicket(otherKey, VECTOR_VERIFY_KEY, VECTOR_EXPIRES - 1, { expectedKeyId: 1 })).toEqual({
      ok: false,
      reason: "keyid",
    });
    expect(verifyTicket(otherKey, VECTOR_VERIFY_KEY, VECTOR_EXPIRES - 1, { expectedKeyId: 2 }).ok).toBe(true);
    // Without a pinned expectation the id byte is the caller's lookup key.
    expect(verifyTicket(otherKey, VECTOR_VERIFY_KEY, VECTOR_EXPIRES - 1).ok).toBe(true);
    // And the vector frame against an expectation it does not carry.
    expect(verifyTicket(t, VECTOR_VERIFY_KEY, VECTOR_EXPIRES - 1, { expectedKeyId: 7 })).toEqual({
      ok: false,
      reason: "keyid",
    });
  });

  it("rejects non-zero flags", () => {
    const bad = Buffer.from(t);
    bad[5] = 1;
    expect(verifyTicket(new Uint8Array(bad), VECTOR_VERIFY_KEY, VECTOR_EXPIRES - 1)).toEqual({
      ok: false,
      reason: "flags",
    });
  });

  it("rejects non-zero reserved bytes", () => {
    const bad = Buffer.from(t);
    bad[6] = 0;
    bad[7] = 1;
    expect(verifyTicket(new Uint8Array(bad), VECTOR_VERIFY_KEY, VECTOR_EXPIRES - 1)).toEqual({
      ok: false,
      reason: "reserved",
    });
  });

  it("rejects a short frame and other length faults", () => {
    expect(verifyTicket(new Uint8Array(0), VECTOR_VERIFY_KEY, VECTOR_EXPIRES - 1)).toEqual({ ok: false, reason: "length" });
    expect(verifyTicket(t.subarray(0, 143), VECTOR_VERIFY_KEY, VECTOR_EXPIRES - 1)).toEqual({ ok: false, reason: "length" });
    expect(verifyTicket(new Uint8Array([...t, 0]), VECTOR_VERIFY_KEY, VECTOR_EXPIRES - 1)).toEqual({ ok: false, reason: "length" });
  });

  it("rejects a corrupted magic", () => {
    const bad = Buffer.from(t);
    bad.write("DZT2", 0, "ascii");
    expect(verifyTicket(new Uint8Array(bad), VECTOR_VERIFY_KEY, VECTOR_EXPIRES - 1)).toEqual({ ok: false, reason: "magic" });
  });

  it("the signed region is exactly bytes [0..80): flipping byte 79 fails, byte 80 is a signature byte", () => {
    expect(verifyTicket(flipped(t, SIGNED_BYTES - 1), VECTOR_VERIFY_KEY, VECTOR_EXPIRES - 1).ok).toBe(false);
    expect(verifyTicket(flipped(t, SIGNED_BYTES), VECTOR_VERIFY_KEY, VECTOR_EXPIRES - 1).ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Relay origin (RELAY_URL) rules

describe("relay connect ticket — normalizeRelayOrigin", () => {
  it("accepts https origins and returns them without a trailing slash", () => {
    expect(normalizeRelayOrigin("https://relay.example.com")).toEqual({ ok: true, origin: "https://relay.example.com" });
    expect(normalizeRelayOrigin("https://relay.example.com/")).toEqual({ ok: true, origin: "https://relay.example.com" });
    expect(normalizeRelayOrigin("https://relay.example.com:8443")).toEqual({ ok: true, origin: "https://relay.example.com:8443" });
  });

  it("rejects anything beyond an origin and non-https schemes", () => {
    expect(normalizeRelayOrigin("https://relay.example.com/tickets").ok).toBe(false);
    expect(normalizeRelayOrigin("https://relay.example.com?x=1").ok).toBe(false);
    expect(normalizeRelayOrigin("https://relay.example.com#frag").ok).toBe(false);
    expect(normalizeRelayOrigin("https://user:pw@relay.example.com").ok).toBe(false);
    expect(normalizeRelayOrigin("http://relay.example.com").ok).toBe(false);
    expect(normalizeRelayOrigin("ftp://relay.example.com").ok).toBe(false);
    expect(normalizeRelayOrigin("not a url").ok).toBe(false);
    expect(normalizeRelayOrigin("").ok).toBe(false);
  });

  it("the loopback http escape exists for tests only and no other host", () => {
    expect(normalizeRelayOrigin("http://127.0.0.1:8087", { allowInsecureLoopback: true })).toEqual({
      ok: true,
      origin: "http://127.0.0.1:8087",
    });
    expect(normalizeRelayOrigin("http://localhost", { allowInsecureLoopback: true })).toEqual({
      ok: true,
      origin: "http://localhost",
    });
    expect(normalizeRelayOrigin("http://[::1]:9000", { allowInsecureLoopback: true }).ok).toBe(true);
    // Without the escape — the shape every production call site uses — even
    // loopback http is refused.
    expect(normalizeRelayOrigin("http://127.0.0.1:8087").ok).toBe(false);
    expect(normalizeRelayOrigin("http://localhost").ok).toBe(false);
    // And the escape never opens non-loopback hosts.
    expect(normalizeRelayOrigin("http://relay.example.com", { allowInsecureLoopback: true }).ok).toBe(false);
    expect(normalizeRelayOrigin("http://sub.localhost.evil.com", { allowInsecureLoopback: true }).ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Environment configuration — fail closed

describe("relay connect ticket — relayTicketConfigFromEnv", () => {
  const GOOD_KEY = Buffer.from(VECTOR_SEED).toString("base64");
  const GOOD_ENV = { RELAY_TICKET_PRIVATE_KEY: GOOD_KEY, RELAY_URL: "https://relay.example.com" };

  it("accepts a well-formed configuration; keyId defaults to 1", () => {
    const result = relayTicketConfigFromEnv(GOOD_ENV);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.config.keyId).toBe(1);
    expect(Buffer.from(result.config.seed).toString("hex")).toBe(SEED_HEX);
    expect(result.config.relay).toBe("https://relay.example.com");
  });

  it("RELAY_TICKET_KEY_ID is honored as a strict decimal 0..255", () => {
    expect(relayTicketConfigFromEnv({ ...GOOD_ENV, RELAY_TICKET_KEY_ID: "7" }).ok).toBe(true);
    const zero = relayTicketConfigFromEnv({ ...GOOD_ENV, RELAY_TICKET_KEY_ID: "0" });
    expect(zero.ok).toBe(true);
    if (zero.ok) expect(zero.config.keyId).toBe(0);
    const high = relayTicketConfigFromEnv({ ...GOOD_ENV, RELAY_TICKET_KEY_ID: "255" });
    expect(high.ok).toBe(true);
    if (high.ok) expect(high.config.keyId).toBe(255);
    for (const bad of ["256", "abc", "-1", "1.5", "01", " 1", "1 ", "+2"]) {
      expect(relayTicketConfigFromEnv({ ...GOOD_ENV, RELAY_TICKET_KEY_ID: bad }).ok).toBe(false);
    }
    // An empty value means "unset" — the default 1 — not a malformed one.
    const empty = relayTicketConfigFromEnv({ ...GOOD_ENV, RELAY_TICKET_KEY_ID: "" });
    expect(empty.ok).toBe(true);
    if (empty.ok) expect(empty.config.keyId).toBe(1);
  });

  it("a missing or malformed private key fails closed", () => {
    expect(relayTicketConfigFromEnv({ RELAY_URL: "https://relay.example.com" })).toEqual({ ok: false, reason: "key_missing" });
    expect(relayTicketConfigFromEnv({ RELAY_TICKET_PRIVATE_KEY: "", RELAY_URL: "https://relay.example.com" })).toEqual({
      ok: false,
      reason: "key_missing",
    });
    // Not the standard alphabet (base64url char), garbage, or the wrong byte
    // length — all key_malformed.
    expect(relayTicketConfigFromEnv({ RELAY_TICKET_PRIVATE_KEY: "A-bC-defG", RELAY_URL: "https://relay.example.com" })).toEqual({
      ok: false,
      reason: "key_malformed",
    });
    expect(
      relayTicketConfigFromEnv({ RELAY_TICKET_PRIVATE_KEY: Buffer.alloc(31).toString("base64"), RELAY_URL: "https://relay.example.com" }),
    ).toEqual({ ok: false, reason: "key_malformed" });
    expect(
      relayTicketConfigFromEnv({ RELAY_TICKET_PRIVATE_KEY: Buffer.alloc(33).toString("base64"), RELAY_URL: "https://relay.example.com" }),
    ).toEqual({ ok: false, reason: "key_malformed" });
  });

  it("a missing or malformed RELAY_URL fails closed — non-https can never pass the route", () => {
    expect(relayTicketConfigFromEnv({ RELAY_TICKET_PRIVATE_KEY: GOOD_KEY })).toEqual({ ok: false, reason: "relay_missing" });
    expect(relayTicketConfigFromEnv({ RELAY_TICKET_PRIVATE_KEY: GOOD_KEY, RELAY_URL: "" })).toEqual({ ok: false, reason: "relay_missing" });
    for (const bad of ["http://relay.example.com", "https://relay.example.com/x", "nonsense", "https://user@relay.example.com"]) {
      expect(relayTicketConfigFromEnv({ RELAY_TICKET_PRIVATE_KEY: GOOD_KEY, RELAY_URL: bad })).toEqual({
        ok: false,
        reason: "relay_malformed",
      });
    }
    // The production default refuses loopback http too.
    expect(
      relayTicketConfigFromEnv({ RELAY_TICKET_PRIVATE_KEY: GOOD_KEY, RELAY_URL: "http://127.0.0.1:8087" }),
    ).toEqual({ ok: false, reason: "relay_malformed" });
    // ... which only the explicit test escape opens.
    const loopback = relayTicketConfigFromEnv({ RELAY_TICKET_PRIVATE_KEY: GOOD_KEY, RELAY_URL: "http://127.0.0.1:8087" }, { allowInsecureLoopback: true });
    expect(loopback.ok).toBe(true);
  });
});
