// The remote page's clock for its node (lib/browser/node.ts): one round after
// another, each as soon as the last one says; at once when woken — the tab
// shown again, the network back, the window focused — and never two rounds
// at once. NO WAIT IS EVER LEFT PENDING: not after `stop()` (the page is
// going away, or the component unmounts), and not once the node is done —
// checked before AND after every round, so a node that halts in the middle
// of one leaves nothing behind.
//
// This module keeps no timer of its own. The one real timer of the page is
// in app/remote/page.tsx, which hands it in as a `Waiter`; the node itself
// (lib/browser/**) stays timer-free and runs on an injected clock.

import type { RemoteNode } from "@/lib/browser/node";

/** How the page waits. */
export interface Waiter {
  /** Call `later` once, `ms` from now; answers what `cancel` takes back. */
  after(ms: number, later: () => void): unknown;
  cancel(handle: unknown): void;
}

export interface Loop {
  /** A round now. */
  wake: () => void;
  /** For good: the pending wait is taken back, and a round under way
   *  schedules nothing after it. */
  stop: () => void;
  /** Whether a wait is pending. */
  pending: () => boolean;
}

/** Why the node is done, if it is. */
type Done = "signed out" | "halted";

/** Run `node` until it is done or the loop is stopped. `onSignedOut` is
 *  called once, when the account session is gone; a halted node (another
 *  room than the password derives) says so in its own view, which the page
 *  draws. */
export function startLoop(node: RemoteNode, waiter: Waiter, onSignedOut: () => void): Loop {
  let stopped = false;
  let handle: unknown = null; // null: no wait pending
  let ticking = false;
  let woken = false;
  let told = false;

  const done = (): Done | null => {
    const view = node.read();
    return view.signedOut ? "signed out" : view.cannotContinue ? "halted" : null;
  };
  /** The node is done: nothing more is asked of it, and the page is told if
   *  it is the account session that ended. */
  const finish = (why: Done): void => {
    if (why === "signed out" && !told) {
      told = true;
      onSignedOut();
    }
  };

  const run = async (): Promise<void> => {
    if (ticking) {
      woken = true; // asked while a round is under way: one more round the moment it ends
      return;
    }
    ticking = true;
    if (handle !== null) {
      waiter.cancel(handle);
      handle = null;
    }
    try {
      while (!stopped) {
        woken = false;
        const before = done();
        if (before) {
          finish(before);
          return;
        }
        const wait = await node.tick();
        if (stopped) return;
        // The node may have stopped in the middle of that round.
        const after = done();
        if (after) {
          finish(after);
          return;
        }
        if (woken) continue;
        // How long is the node's own answer (never less than its least wait).
        handle = waiter.after(wait, () => {
          handle = null;
          void run();
        });
        return;
      }
    } finally {
      ticking = false;
    }
  };

  return {
    wake: () => {
      void run();
    },
    stop: () => {
      stopped = true;
      if (handle !== null) {
        waiter.cancel(handle);
        handle = null;
      }
    },
    pending: () => handle !== null,
  };
}
