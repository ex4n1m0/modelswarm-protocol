// Types of fake-redis.js for the account server's tests. A test double only.
export interface FakeRedisEntry {
  kind: "string" | "list" | "zset";
  value: string | string[] | Map<string, number>;
  expireAt: number | null;
}

export interface FakeRedis {
  keys: Map<string, FakeRedisEntry>;
  calls: string[][];
  listen(): Promise<{ address: string; family: string; port: number }>;
  url(db?: number): string;
  close(): Promise<void>;
  advance(ms: number): void;
  dropConnections(): void;
  setSilent(on: boolean): void;
  setByteByByte(on: boolean): void;
  sendRaw(text: string): void;
}

export function createFakeRedis(options?: { password?: string | null; now?: () => number }): FakeRedis;
