// The room keys this browser RETIRED, kept past the page: by digest — the
// SHA-256 of a key, which tells nothing of the key itself — one list a USER,
// beside the chat identity's seed in localStorage (identity.ts). A page
// loaded again starts with the digests the last one ended with, so that a key
// retired before is not adopted after (lib/browser/node.ts `retire`): without
// them every reload would seat this browser under any old key handed over.
//
// Keyed by the user's name, NEVER by the room's id: that id is derived from
// the password, and a storage outlives the sign-out — readable by any script
// of the origin and by whoever uses the browser next, a thing to test
// password guesses against offline. (A build before this one keyed the list
// by the room's id; the page drops that at its start, `forgetRetiredByRoom`.)
//
// Bounded: the last RETIRED_KEYS_MAX, the oldest forgotten. A storage that
// cannot be read or written costs the digests what it costs the seed — this
// page's own, and none kept.

import type { StorageLike } from "./identity";

/** Room keys this browser remembers as retired, at the most — here and in
 *  the node alike, so that a reload remembers what the page did. */
export const RETIRED_KEYS_MAX = 32;

/** What the node needs of where the digests outlive the page. */
export interface RetiredStore {
  /** The digests kept for this user, the oldest first; none when nothing is. */
  load(): string[];
  /** Keep exactly these, the oldest first. */
  save(digests: readonly string[]): void;
}

/** What the page's storage is to this module. */
export interface RetiredStorage extends StorageLike {
  /** Drops what is kept under a key. Absent where the storage cannot: an
   *  older list stays then, and nothing more is written under it. */
  removeItem?(key: string): void;
}

/** The storage key every list begins with — the user's name follows. */
export const PREFIX = "msw.remote.retired-room-keys.v1:";
const DIGEST = /^[0-9a-f]{64}$/;

/** The digests of the room keys this browser retired, for one user, in a
 *  storage. */
export function retiredIn(storage: RetiredStorage, userName: string): RetiredStore {
  const key = `${PREFIX}${userName}`;
  // A storage that cannot be read is not written either: digests may be
  // there, and replacing them would forget them.
  let readable = true;
  return {
    load(): string[] {
      let stored: string | null;
      try {
        stored = storage.getItem(key);
      } catch {
        readable = false;
        return [];
      }
      if (stored === null) return [];
      let list: unknown;
      try {
        list = JSON.parse(stored);
      } catch {
        return []; // not a list: none — and written over at the first retirement
      }
      if (!Array.isArray(list)) return [];
      return list.filter((one): one is string => typeof one === "string" && DIGEST.test(one)).slice(-RETIRED_KEYS_MAX);
    },
    save(digests: readonly string[]): void {
      if (!readable) return;
      try {
        storage.setItem(key, JSON.stringify(digests.slice(-RETIRED_KEYS_MAX)));
      } catch {
        // Not persistable: this page's own.
      }
    },
  };
}

/** The list a build before this one kept under the ROOM's id — a thing
 *  derived from the password, and so not to be left in a storage: dropped,
 *  where the storage can. `roomHex` is used for that alone, and kept by
 *  nothing. */
export function forgetRetiredByRoom(storage: RetiredStorage, roomHex: string): void {
  try {
    storage.removeItem?.(`${PREFIX}${roomHex}`);
  } catch {
    // Not removable: it stays, and nothing more is written under it.
  }
}
