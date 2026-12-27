// Hub storage for the OnlyHumans API port (ADR-013 D4, P3 slice 5).
//
// `HubStore` is the single interface the hub routes talk to. Two
// implementations, mirroring lib/store.ts's MemoryStore/PgStore split:
//   - UpstashHubStore: plain fetch to a REST store that speaks the Upstash
//     protocol (no SDK), constructed only when a complete pair of its two
//     environment variables is set — see STORE_VARIABLES below.
//   - MemoryHubStore:  Maps + injectable clock, used ONLY via explicit test
//     injection (setHubStore). Production FAILS CLOSED with 503 when the env
//     vars are absent (matching the reference) — never a silent memory serve.
//
// WHERE IT RUNS. Until 2026-12-27 the store was a Redis hosted by Upstash,
// whose free allowance of 500,000 commands a month ran out before the month
// did. It is now the account owner's own service (services/hub-store of this
// repository: a Redis on the owner's VM behind HTTPS), which answers the same
// protocol, so this class did not change. The Upstash pair stays as the
// fallback it was, and the choice between them is a pair of variables.
//
// UNIVERSE ISOLATION (D4): this hub is a SEPARATE universe from
// onlyhumans.deepflux.space. Two independent layers keep them apart:
//   1. DEDICATED env vars (DM1_HUB_STORE_* / DM1_UPSTASH_REDIS_REST_*) — the
//      tracker never reads the reference's UPSTASH_REDIS_REST_URL / _TOKEN.
//   2. A `dm1:` prefix on EVERY key — even if both pointed at one store
//      instance, dm1:peer:/room:/inbox:/presence never collide with the
//      reference's bare peer:/room:/inbox:/presence keyspace. The owner's
//      service serves no key outside dm1:.
//
// OPAQUE-RECORD INVARIANT: records are stored VERBATIM (JSON.stringify of the
// validated body) and returned verbatim. PUBLIC-signature + key→id verification
// happens at the ROUTE layer (lib/hub-crypto.ts) before storage; this store
// never decodes keys or inspects `env_json`, and clients re-verify on read
// (hub.rs). Compatible with lib/store.ts's "no prompt/completion text" rule:
// the inbox's only free-form payload is opaque sealed ciphertext, bytes in /
// bytes out, never parsed or logged.
//
// TTLs mirror OnlyHumans-main/api/*.ts: peer/room 300 s, inbox 86400 s (last
// 32 items per box), presence 300 s (the whole zset self-destructs at 900 s).
// Expiry is row-aging in MemoryHubStore (expiresAt vs the injected clock) and
// server-side EX / score-pruning in UpstashHubStore — no timers or sweepers.
//
// RATE LIMITING is deliberately NOT here: the reference's redis `rl:` keys
// are replaced by the tracker's in-memory RateLimiter (lib/ratelimit.ts) at
// the route layer, per the D4 handoff.

import type { HubMailItem, HubRegistration, HubRoomHost } from "@/lib/hub-schemas";

export const HUB_PEER_TTL_S = 300;
export const HUB_ROOM_TTL_S = 300;
export const HUB_INBOX_TTL_S = 86400;
export const HUB_INBOX_MAX_PER_BOX = 32;
export const HUB_PRESENCE_TTL_S = 300;
/** The whole presence zset self-destructs if every app disappears. */
export const HUB_PRESENCE_SET_TTL_S = HUB_PRESENCE_TTL_S * 3;

export interface HubStore {
  getPeer(peerId: string): Promise<HubRegistration | null>;
  setPeer(peerId: string, record: HubRegistration): Promise<void>;
  getRoom(roomId: string): Promise<HubRoomHost | null>;
  /** SET with optional NX. Returns false when NX refused (a live record
   *  exists) — the room-creation election lost. */
  setRoom(roomId: string, record: HubRoomHost, nx: boolean): Promise<boolean>;
  /** Append a mixed-recipient batch: rpush each item, then per box refresh
   *  the TTL and trim to the last HUB_INBOX_MAX_PER_BOX items. */
  appendInbox(items: HubMailItem[]): Promise<void>;
  /** Destructive drain: return every queued item and clear the box. */
  drainInbox(peerId: string): Promise<HubMailItem[]>;
  /** Heartbeat: register the token's expiry, prune dead tokens, return the
   *  live count (including this token). */
  presenceBeat(token: string): Promise<number>;
  presenceLeave(token: string): Promise<void>;
}

// ---------------------------------------------------------------------------
// Upstash REST (plain fetch, no SDK) — mirrors OnlyHumans-main/api discipline.

interface UpstashResult {
  result?: unknown;
  /** Present when this one command of a pipeline was refused by the store. */
  error?: string;
}

export class UpstashHubStore implements HubStore {
  private url: string;
  constructor(
    url: string,
    private token: string,
    private clock: () => number = Date.now,
    /**
     * How a single command travels. "path": in the URL — the form this
     * class has always used, and Upstash's own. "body": `POST /<command>`
     * with the arguments as a JSON array. The owner's store asks for this
     * one: a server that accepts very long URLs from strangers can be made
     * to spend its memory before it has checked anybody's token, and a
     * registration's address list makes a long URL. A body is read only
     * after the token is checked.
     */
    private form: "path" | "body" = "path",
  ) {
    this.url = url.replace(/\/$/, "");
  }

  private headers(): Record<string, string> {
    return { Authorization: `Bearer ${this.token}` };
  }

  /** `POST /<command>` with the arguments as a JSON array in the body. */
  private async post(command: string, args: string[]): Promise<Response> {
    return fetch(`${this.url}/${command}`, {
      method: "POST",
      headers: { ...this.headers(), "Content-Type": "application/json" },
      body: JSON.stringify(args),
    });
  }

  private key(suffix: string): string {
    return `dm1:${suffix}`;
  }

  private async set(key: string, value: string, opts: { ex: number; nx?: boolean }): Promise<boolean> {
    let r: Response;
    if (this.form === "body") {
      r = await this.post("set", [key, value, "EX", String(opts.ex), ...(opts.nx ? ["NX"] : [])]);
    } else {
      let u = `${this.url}/set/${encodeURIComponent(key)}/${encodeURIComponent(value)}?EX=${opts.ex}`;
      if (opts.nx) u += "&NX";
      r = await fetch(u, { headers: this.headers() });
    }
    if (!r.ok) throw new Error(`upstash set ${r.status}: ${await r.text()}`);
    const j = (await r.json()) as UpstashResult;
    return j.result === "OK"; // null when NX refused
  }

  private async get(key: string): Promise<string | null> {
    const r =
      this.form === "body"
        ? await this.post("get", [key])
        : await fetch(`${this.url}/get/${encodeURIComponent(key)}`, { headers: this.headers() });
    if (!r.ok) throw new Error(`upstash get ${r.status}: ${await r.text()}`);
    const j = (await r.json()) as UpstashResult;
    return typeof j.result === "string" ? j.result : null;
  }

  /**
   * Run a pipeline. Every command in it must have succeeded: an answer that
   * carries an `{error}` for one of them is thrown — naming that command,
   * never its arguments — so the caller reports a failure instead of
   * believing a write that did not happen. (The store answers 200 with such
   * an element when Redis refuses one command, for want of memory; the mail
   * then stays with its sender, who tries again.)
   */
  private async pipe(commands: unknown[][]): Promise<UpstashResult[]> {
    const r = await fetch(`${this.url}/pipeline`, {
      method: "POST",
      headers: { ...this.headers(), "Content-Type": "application/json" },
      body: JSON.stringify(commands),
    });
    if (!r.ok) throw new Error(`upstash pipe ${r.status}: ${await r.text()}`);
    const j = (await r.json()) as unknown;
    if (!Array.isArray(j)) throw new Error("upstash pipe: unexpected body");
    for (const [i, element] of j.entries()) {
      if (element !== null && typeof element === "object" && "error" in element) {
        const name = Array.isArray(commands[i]) ? String(commands[i][0]) : "?";
        throw new Error(`upstash pipe: ${name} failed: ${String(element.error).slice(0, 200)}`);
      }
    }
    return j as UpstashResult[];
  }

  async getPeer(peerId: string): Promise<HubRegistration | null> {
    return parseRecord<HubRegistration>(await this.get(this.key(`peer:${peerId}`)));
  }

  async setPeer(peerId: string, record: HubRegistration): Promise<void> {
    await this.set(this.key(`peer:${peerId}`), JSON.stringify(record), { ex: HUB_PEER_TTL_S });
  }

  async getRoom(roomId: string): Promise<HubRoomHost | null> {
    return parseRecord<HubRoomHost>(await this.get(this.key(`room:${roomId}`)));
  }

  async setRoom(roomId: string, record: HubRoomHost, nx: boolean): Promise<boolean> {
    return this.set(this.key(`room:${roomId}`), JSON.stringify(record), { ex: HUB_ROOM_TTL_S, nx });
  }

  async appendInbox(items: HubMailItem[]): Promise<void> {
    const commands: unknown[][] = [];
    for (const it of items) commands.push(["rpush", this.key(`inbox:${it.to}`), JSON.stringify(it)]);
    for (const to of new Set(items.map((it) => it.to))) {
      commands.push(["expire", this.key(`inbox:${to}`), String(HUB_INBOX_TTL_S)]);
      commands.push(["ltrim", this.key(`inbox:${to}`), String(-HUB_INBOX_MAX_PER_BOX), "-1"]);
    }
    await this.pipe(commands);
  }

  async drainInbox(peerId: string): Promise<HubMailItem[]> {
    const box = this.key(`inbox:${peerId}`);
    // With the owner's store one command empties the box, so nothing pushed
    // between the reading and the clearing is lost: LMPOP answers
    // [key, items], or null when the box is empty. Upstash's pipeline runs
    // its commands one after another, so there the two stay as they were.
    let raw: unknown;
    if (this.form === "body") {
      const popped = (await this.pipe([["lmpop", "1", box, "LEFT", "COUNT", String(HUB_INBOX_MAX_PER_BOX)]]))[0]?.result;
      raw = Array.isArray(popped) ? popped[1] : null;
    } else {
      raw = (await this.pipe([["lrange", box, "0", "-1"], ["del", box]]))[0]?.result;
    }
    if (!Array.isArray(raw)) return [];
    return raw
      .map((s) => parseRecord<HubMailItem>(typeof s === "string" ? s : null))
      .filter((x): x is HubMailItem => x !== null);
  }

  async presenceBeat(token: string): Promise<number> {
    const expiresAt = Math.floor(this.clock() / 1000) + HUB_PRESENCE_TTL_S;
    await this.pipe([
      ["zadd", this.key("presence"), String(expiresAt), token],
      ["expire", this.key("presence"), String(HUB_PRESENCE_SET_TTL_S)],
    ]);
    return this.pruneAndCount();
  }

  async presenceLeave(token: string): Promise<void> {
    await this.pipe([["zrem", this.key("presence"), token]]);
  }

  private async pruneAndCount(): Promise<number> {
    const now = Math.floor(this.clock() / 1000);
    const res = await this.pipe([
      ["zremrangebyscore", this.key("presence"), "-inf", String(now)],
      ["zcard", this.key("presence")],
    ]);
    return Number(res[1]?.result ?? 0);
  }
}

/** Defensive parse: a corrupt stored blob reads as absent, never throws. */
function parseRecord<T>(raw: string | null): T | null {
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// In-memory fallback (tests / unconfigured env) — row-aging TTL, no timers.

interface Aged<T> {
  value: T;
  expiresAt: number; // epoch ms
}

export class MemoryHubStore implements HubStore {
  private peers = new Map<string, Aged<HubRegistration>>();
  private rooms = new Map<string, Aged<HubRoomHost>>();
  private inboxes = new Map<string, Aged<HubMailItem[]>>();
  private presence = new Map<string, number>(); // token -> expiresAt (epoch ms)

  constructor(private clock: () => number = Date.now) {}

  private live<T>(entry: Aged<T> | undefined): T | null {
    return entry && entry.expiresAt > this.clock() ? entry.value : null;
  }

  async getPeer(peerId: string): Promise<HubRegistration | null> {
    return this.live(this.peers.get(peerId));
  }

  async setPeer(peerId: string, record: HubRegistration): Promise<void> {
    this.peers.set(peerId, { value: record, expiresAt: this.clock() + HUB_PEER_TTL_S * 1000 });
  }

  async getRoom(roomId: string): Promise<HubRoomHost | null> {
    return this.live(this.rooms.get(roomId));
  }

  async setRoom(roomId: string, record: HubRoomHost, nx: boolean): Promise<boolean> {
    if (nx && this.live(this.rooms.get(roomId)) !== null) return false;
    this.rooms.set(roomId, { value: record, expiresAt: this.clock() + HUB_ROOM_TTL_S * 1000 });
    return true;
  }

  async appendInbox(items: HubMailItem[]): Promise<void> {
    const now = this.clock();
    for (const to of new Set(items.map((it) => it.to))) {
      const existing = this.live(this.inboxes.get(to)) ?? [];
      const merged = [...existing, ...items.filter((it) => it.to === to)];
      this.inboxes.set(to, {
        value: merged.slice(-HUB_INBOX_MAX_PER_BOX),
        expiresAt: now + HUB_INBOX_TTL_S * 1000,
      });
    }
  }

  async drainInbox(peerId: string): Promise<HubMailItem[]> {
    const items = this.live(this.inboxes.get(peerId)) ?? [];
    this.inboxes.delete(peerId);
    return items;
  }

  async presenceBeat(token: string): Promise<number> {
    this.presence.set(token, this.clock() + HUB_PRESENCE_TTL_S * 1000);
    this.prunePresence();
    return this.presence.size;
  }

  async presenceLeave(token: string): Promise<void> {
    this.presence.delete(token);
  }

  private prunePresence(): void {
    const now = this.clock();
    for (const [token, expiresAt] of this.presence) {
      if (expiresAt <= now) this.presence.delete(token);
    }
  }
}

// ---------------------------------------------------------------------------
// Factory + test injection point (mirrors store.ts getStore / context init).

/** No injected store and no complete pair of the store's variables. Routes map
 *  this to 503 (fail closed) so production never silently serves from memory;
 *  the reference 503s the same way. Tests inject MemoryHubStore explicitly via
 *  setHubStore. */
export class HubNotConfiguredError extends Error {
  constructor() {
    super("hub storage not configured");
    this.name = "HubNotConfiguredError";
  }
}

let singleton: HubStore | null = null;

/**
 * The store's variables, in order of preference: the first pair that is set
 * completely names the store. The owner's own service speaks the same
 * protocol as Upstash, so both go through the one class.
 *   - DM1_HUB_STORE_URL / DM1_HUB_STORE_TOKEN — the owner's own store
 *     (services/hub-store), since 2026-12-27.
 *   - DM1_UPSTASH_REDIS_REST_URL / DM1_UPSTASH_REDIS_REST_TOKEN — Upstash,
 *     the store before that.
 * A half-set pair names nothing: one store's address with the other's token
 * would only be refused (401) by every request.
 */
export const HUB_STORE_VARIABLES: ReadonlyArray<readonly [url: string, token: string, form: "path" | "body"]> = [
  ["DM1_HUB_STORE_URL", "DM1_HUB_STORE_TOKEN", "body"],
  ["DM1_UPSTASH_REDIS_REST_URL", "DM1_UPSTASH_REDIS_REST_TOKEN", "path"],
];

/** The address, token and form the variables name, or null when none is set completely. */
export function hubStoreEnv(
  env: Record<string, string | undefined> = process.env,
): { url: string; token: string; form: "path" | "body" } | null {
  for (const [urlName, tokenName, form] of HUB_STORE_VARIABLES) {
    const url = env[urlName];
    const token = env[tokenName];
    if (url && token) return { url, token, form };
  }
  return null;
}

/** Env-driven hub store. The injectable clock keeps TTL row-aging coherent
 *  with the route context clock (never Date.now() directly in routes). An
 *  explicitly injected store (tests) wins; otherwise the REST store that
 *  HUB_STORE_VARIABLES names (see hubStoreEnv); otherwise throws
 *  HubNotConfiguredError (NOT a memory fallback). */
export function getHubStore(clock: () => number = Date.now): HubStore {
  if (singleton) return singleton;
  const named = hubStoreEnv();
  if (named) {
    singleton = new UpstashHubStore(named.url, named.token, clock, named.form);
    return singleton;
  }
  throw new HubNotConfiguredError();
}

/** Replace the hub store — the test injection point (null resets to lazy). */
export function setHubStore(store: HubStore | null): void {
  singleton = store;
}
