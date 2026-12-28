// Request-scoped dependencies for every route: store, clock, hub signing
// keys, rate limiter, and admin/public knobs. The default context is built
// lazily from env; tests override it wholesale with initTrackerContext.

import { getStore, type TrackerStore } from "@/lib/store";
import { publicKeyOf, type KeyPair } from "@/lib/crypto";
import { parseCanaryPins } from "@/lib/challenge";
import { RateLimiter, DEFAULT_RATE_LIMITS, type RateLimits } from "@/lib/ratelimit";
import { ACCOUNT_INVITES_PER_USER, SIGNUP_OPEN_ACCOUNTS } from "@/lib/constants";

export interface TrackerContext {
  store: TrackerStore;
  /** Injectable clock (epoch ms). Never call Date.now() directly in routes. */
  now(): number;
  /** Hub Ed25519 signing key (catalog envelope + eligibility leases). */
  keys: KeyPair;
  limiter: RateLimiter;
  limits: RateLimits;
  /** Admin bearer token for X-MSP-Admin (env ADMIN_TOKEN). Null = admin disabled. */
  adminToken: string | null;
  /** Device verification URL returned by /auth/device/start. */
  verifyUrl: string;
  /** Auto-approve device enrollments at /auth/device/start (env
   *  DEVICE_AUTO_APPROVE=1; owner decision 2026-10-06). Bounded by the
   *  enroll rate limit (10/min/IP) and deviceApprovalCap; beyond the cap
   *  devices wait for manual /verify approval exactly as before. */
  autoApproveDevices: boolean;
  /** Max distinct enrolled installations under auto-approval (env
   *  DEVICE_APPROVAL_CAP, default 250). */
  deviceApprovalCap: number;
  /** Website-account signup open (env ACCOUNT_SIGNUP_OPEN=1; default
   *  closed). The owner flips it at deploy — /account/signup returns 403
   *  signup_closed while closed. */
  accountSignupOpen: boolean;
  /** The first accounts that may sign up without an invitation (env
   *  ACCOUNT_OPEN_SEATS, default SIGNUP_OPEN_ACCOUNTS = 10; ADR-053).
   *  Counted against all accounts; from the next one an invitation code is
   *  needed. */
  accountOpenSeats: number;
  /** Invitation codes each account owns (env ACCOUNT_INVITES_PER_USER,
   *  default ACCOUNT_INVITES_PER_USER = 10): single use, one new account
   *  each. */
  accountInvitesPerUser: number;
  /** Pinned greedy-canary possession digests per profile (env
   *  MSP_CANARY_PINS, JSON profileId -> "sha256:<64 hex>"; D16 / ADR-028
   *  §7). Null = unset (v0 legacy mode: nonce-bound prompt, no digest).
   *  When set, strict mode applies: challenging a profile without a pin
   *  is refused — hash-only values, never token streams (content-blind). */
  canaryPins: ReadonlyMap<string, string> | null;
}

/** Development-only deterministic seed so local/CI builds can sign catalogs
 *  without secrets. NEVER valid in production: MSP_HUB_SEED (64 hex chars)
 *  must be set there — see keysFromEnv. */
const DEV_SEED_HEX = "9d61b862b05cbaeba8a3b3a5d8f1b1b7a4c1e2f3a5b6c7d8e9f0a1b2c3d4e5f6";

function keysFromEnv(): KeyPair {
  const seedHex = process.env.MSP_HUB_SEED;
  if (seedHex && /^[0-9a-f]{64}$/i.test(seedHex)) {
    const seed = new Uint8Array(Buffer.from(seedHex, "hex"));
    return { secretKey: seed, publicKey: publicKeyOf(seed) };
  }
  // Fail closed in production: signing catalogs/leases with the
  // repo-published dev key would be total protocol compromise (any repo
  // reader could forge leases). A malformed value is treated the same as
  // a missing one — never silently downgraded.
  if (process.env.VERCEL_ENV === "production" || process.env.NODE_ENV === "production") {
    throw new Error(
      "MSP_HUB_SEED (64 hex chars) is required in production — refusing to sign with the development key",
    );
  }
  if (seedHex) {
    console.warn("MSP_HUB_SEED malformed (want 64 hex chars); using the development key");
  }
  const seed = new Uint8Array(Buffer.from(DEV_SEED_HEX, "hex"));
  return { secretKey: seed, publicKey: publicKeyOf(seed) };
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function buildDefaultContext(): TrackerContext {
  const now = () => Date.now();
  const store = getStore(now);
  return {
    store,
    now,
    keys: keysFromEnv(),
    limiter: new RateLimiter(now),
    limits: {
      peerPerInstallation: envInt("MSP_RATE_PEER", DEFAULT_RATE_LIMITS.peerPerInstallation),
      unsignedPerIp: envInt("MSP_RATE_UNSIGNED", DEFAULT_RATE_LIMITS.unsignedPerIp),
      enrollPerIp: envInt("MSP_RATE_ENROLL", DEFAULT_RATE_LIMITS.enrollPerIp),
      publicPerIp: envInt("MSP_RATE_PUBLIC", DEFAULT_RATE_LIMITS.publicPerIp),
      accountPerIp: envInt("MSP_RATE_ACCOUNT", DEFAULT_RATE_LIMITS.accountPerIp),
    },
    adminToken: process.env.ADMIN_TOKEN ?? null,
    verifyUrl: process.env.DEVICE_VERIFY_URL ?? "https://modelswarm.deepflux.space/verify",
    autoApproveDevices: process.env.DEVICE_AUTO_APPROVE === "1",
    deviceApprovalCap: envInt("DEVICE_APPROVAL_CAP", 250),
    accountSignupOpen: process.env.ACCOUNT_SIGNUP_OPEN === "1",
    accountOpenSeats: envInt("ACCOUNT_OPEN_SEATS", SIGNUP_OPEN_ACCOUNTS),
    accountInvitesPerUser: envInt("ACCOUNT_INVITES_PER_USER", ACCOUNT_INVITES_PER_USER),
    // Malformed pins fail closed at context build (see parseCanaryPins).
    canaryPins: parseCanaryPins(process.env.MSP_CANARY_PINS),
  };
}

let ctx: TrackerContext | null = null;

/** Lazily-created default context (env-driven). */
export function getTrackerContext(): TrackerContext {
  if (!ctx) ctx = buildDefaultContext();
  return ctx;
}

/**
 * Replace the context — the test injection point. Any field not provided
 * falls back to a fresh default (a new MemoryStore when no database is
 * named, so tests never share state with the default context).
 */
export function initTrackerContext(overrides: Partial<TrackerContext> = {}): TrackerContext {
  const base = buildDefaultContext();
  ctx = {
    ...base,
    ...overrides,
    // `now` is a plain function property; spread copies it, but guard anyway.
    now: overrides.now ?? base.now,
  };
  // Keep the store clock coherent with the context clock when only `now` is
  // overridden and the caller did not pass a store.
  if (overrides.now && !overrides.store) {
    ctx.store = getStore(ctx.now);
  }
  return ctx;
}

/** Test helper: fingerprint of the hub public key (hex). */
export function hubPublicKeyHex(c: TrackerContext): string {
  return Buffer.from(c.keys.publicKey).toString("hex");
}
