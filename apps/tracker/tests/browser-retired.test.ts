// Where the digests of the room keys this browser RETIRED outlive the page
// (lib/browser/retired.ts): one list a USER in localStorage, beside the chat
// identity's seed — read once at a page's start, written as one is added; the
// last 32 at the most, the oldest forgotten; nothing kept where nothing can
// be read, and nothing written over what could not be read.
//
// Keyed by the user's name, never by the room's id: the room's id is derived
// from the password, and a storage is readable by any script of the origin
// and by whoever uses the browser next — a thing to test password guesses
// against offline. The digests themselves say nothing of a key.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PREFIX, RETIRED_KEYS_MAX, forgetRetiredByRoom, retiredIn, type RetiredStorage } from "@/lib/browser/retired";
import { IDENTITY_STORAGE_KEY } from "@/lib/browser/identity";

/** A storage in memory: what localStorage is to the page. */
function storage(): RetiredStorage & { map: Map<string, string>; removed: string[] } {
  const map = new Map<string, string>();
  const removed: string[] = [];
  return {
    map,
    removed,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, value),
    removeItem: (key) => {
      removed.push(key);
      map.delete(key);
    },
  };
}
/** A digest's shape: 64 hex characters, each its own number. */
const digest = (n: number): string => n.toString(16).padStart(64, "0");
/** The shape of a room's id: 32 hex characters. */
const ROOM = "ab".repeat(16);
const ofUser = (name: string): string => `${PREFIX}${name}`;

describe("the digests of the room keys this browser retired — kept past the page", () => {
  it("keyed by the USER's name, never by the room's id — nothing derived from the password is a storage key", () => {
    const s = storage();
    retiredIn(s, "fleetowner").save([digest(1), digest(2)]);
    expect([...s.map.keys()]).toEqual([ofUser("fleetowner")]);
    expect(ofUser("fleetowner")).not.toContain(ROOM);
    // No storage key carries a room's id.
    for (const key of s.map.keys()) expect(key, key).not.toMatch(/[0-9a-f]{32}/);
    expect(retiredIn(s, "fleetowner").load()).toEqual([digest(1), digest(2)]);
    // Another user of this browser: another list — and the identity's seed is not touched.
    s.map.set(IDENTITY_STORAGE_KEY, "ff".repeat(32));
    retiredIn(s, "someone-else").save([digest(9)]);
    expect([...s.map.keys()]).toEqual([ofUser("fleetowner"), IDENTITY_STORAGE_KEY, ofUser("someone-else")]);
    expect(retiredIn(s, "fleetowner").load()).toEqual([digest(1), digest(2)]);
    expect(retiredIn(s, "someone-else").load()).toEqual([digest(9)]);
    expect(s.map.get(IDENTITY_STORAGE_KEY)).toBe("ff".repeat(32));
  });

  it("nothing kept: none read, and nothing written until a key is retired", () => {
    const s = storage();
    const store = retiredIn(s, "fleetowner");
    expect(store.load()).toEqual([]);
    expect([...s.map.keys()]).toEqual([]);
  });

  it("kept by digest, the oldest first — and read back by the page after", () => {
    const s = storage();
    retiredIn(s, "fleetowner").save([digest(1), digest(2), digest(3)]);
    expect(JSON.parse(s.map.get(ofUser("fleetowner")) ?? "null")).toEqual([digest(1), digest(2), digest(3)]);
    expect(retiredIn(s, "fleetowner").load()).toEqual([digest(1), digest(2), digest(3)]);
  });

  it("at the most 32, the oldest forgotten", () => {
    const s = storage();
    const many = Array.from({ length: RETIRED_KEYS_MAX + 8 }, (_, i) => digest(i + 1));
    retiredIn(s, "fleetowner").save(many);
    expect(retiredIn(s, "fleetowner").load()).toEqual(many.slice(-RETIRED_KEYS_MAX));
    // Written bounded too: what is kept never grows past it, page after page.
    expect(JSON.parse(s.map.get(ofUser("fleetowner")) ?? "null")).toEqual(many.slice(-RETIRED_KEYS_MAX));
    // A list stored longer than that, by an older page: read to the bound just the same.
    s.map.set(ofUser("fleetowner"), JSON.stringify(many));
    expect(retiredIn(s, "fleetowner").load()).toEqual(many.slice(-RETIRED_KEYS_MAX));
  });

  it("a stored list that is not one — or holds what is not a digest — counts for what it is", () => {
    const s = storage();
    s.map.set(ofUser("fleetowner"), "{");
    expect(retiredIn(s, "fleetowner").load()).toEqual([]);
    s.map.set(ofUser("fleetowner"), JSON.stringify(["zz", digest(1), 5, null, digest(2), `${"0".repeat(58)}ABCDEF`])); // the last: a digest's letters, but not lower-case
    expect(retiredIn(s, "fleetowner").load()).toEqual([digest(1), digest(2)]);
    s.map.set(ofUser("fleetowner"), JSON.stringify({ keys: [digest(1)] }));
    expect(retiredIn(s, "fleetowner").load()).toEqual([]);
  });

  it("a storage that cannot be read: nothing is kept, and nothing is written over it", () => {
    let written = 0;
    const store = retiredIn(
      {
        getItem: () => {
          throw new Error("SecurityError");
        },
        setItem: () => void written++,
      },
      "fleetowner",
    );
    expect(store.load()).toEqual([]);
    store.save([digest(1)]);
    expect(written).toBe(0);
  });

  it("a storage that cannot be written: what is stored still reads, and a save says nothing", () => {
    const s = storage();
    retiredIn(s, "fleetowner").save([digest(1)]);
    const store = retiredIn(
      {
        getItem: (key) => s.getItem(key),
        setItem: () => {
          throw new Error("QuotaExceededError");
        },
      },
      "fleetowner",
    );
    expect(() => store.save([digest(1), digest(2)])).not.toThrow();
    expect(store.load()).toEqual([digest(1)]); // what was kept before, kept still
  });
});

describe("the list an earlier build kept by the room's id — dropped at the start", () => {
  it("the one under the room's id goes, and nothing else does", () => {
    const s = storage();
    s.map.set(`${PREFIX}${ROOM}`, JSON.stringify([digest(1)]));
    s.map.set(ofUser("fleetowner"), JSON.stringify([digest(2)]));
    s.map.set(IDENTITY_STORAGE_KEY, "ff".repeat(32));
    forgetRetiredByRoom(s, ROOM);
    expect(s.removed).toEqual([`${PREFIX}${ROOM}`]);
    expect([...s.map.keys()]).toEqual([ofUser("fleetowner"), IDENTITY_STORAGE_KEY]);
    // Nothing under it: nothing asked of the storage.
    expect(s.removed).toHaveLength(1);
    forgetRetiredByRoom(s, "cd".repeat(16));
    expect(s.removed).toHaveLength(2);
    expect([...s.map.keys()]).toEqual([ofUser("fleetowner"), IDENTITY_STORAGE_KEY]);
  });

  it("a storage that cannot drop, or that fails to: the old list stays, and the start goes on", () => {
    const bare = { getItem: (): string | null => null, setItem: (): void => undefined };
    expect(() => forgetRetiredByRoom(bare, ROOM)).not.toThrow();
    const failing: RetiredStorage = {
      getItem: () => null,
      setItem: () => undefined,
      removeItem: () => {
        throw new Error("SecurityError");
      },
    };
    expect(() => forgetRetiredByRoom(failing, ROOM)).not.toThrow();
  });
});

describe("what the page hands the node — read off its source, for the page itself is drawn by no test", () => {
  it("the store under the USER's name, never the room's id — and the room-id form dropped at the start", () => {
    const page = readFileSync(fileURLToPath(new URL("../app/remote/page.tsx", import.meta.url)), "utf8");
    expect(page).toContain("retiredIn(browserStorage, begun.session.userName)");
    expect(page).not.toMatch(/retiredIn\([^)]*room/);
    expect(page).toContain("forgetRetiredByRoom(browserStorage, begun.room.roomHex)");
    expect(page).not.toMatch(/retiredIn\([^)]*roomHex/);
  });
});
