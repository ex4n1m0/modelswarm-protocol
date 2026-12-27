// GET /api/v1/account/directory — the machine directory for the DESKTOP app
// (ADR-013 P2), scoped to the CALLER'S ROOM (migration 0013): the calling
// machine's own account's ACTIVE machines that are in the caller's room, the
// caller itself included, each with its signaling mailbox id when the
// machine has shared one (a null signalingDeviceId =
// online-but-not-controllable). Machines of the account in other rooms, and
// machines that reported no room, are not listed; a caller in no room gets
// {"machines": []}. This is machine-authed (MSP1 envelope + the 24h
// x-msp-session, like the heartbeat) — the app holds no browser cookies; the
// cookie-authed dashboard keeps using GET /account/machines, which stays
// account-wide.
//
// Since migration 0018 the answer also carries `browsers`: the browsers
// signed into the caller's own account that registered for the caller's
// room, each with the peer id, the public key, the name and the proof a
// machine checks before it talks to it — as with a machine's chat identity
// (0015). A browser is never a row of `machines`, and nothing else in the
// answer changes: the key comes last, and an app from before it ignores it.
// It is a second query, like the update rows; when it cannot be read, the
// answer is still the directory, with an empty list — and says so in
// `browsersReadable` (false), so an app keeps the list it had instead of
// taking one failed read for "every browser signed out" (a browser that is
// put out of the room cannot seat itself again).

import { jsonErrorFor, jsonOk, logEvent } from "@/lib/errors";
import { guardPeerGet } from "@/lib/guard";
import type { BrowserIdentityRecord, MachineUpdateRecord } from "@/lib/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request): Promise<Response> {
  const guarded = await guardPeerGet(req);
  if (!guarded.ok) return guarded.response;

  // The signing machine must itself be bound (active) to an account — its
  // session alone is not account membership. Unbound/revoked answer the
  // same 404 (no existence oracle).
  const owner = await guarded.ctx.store.getActiveAccountForInstallation(guarded.installationId);
  if (!owner) {
    return jsonErrorFor("unknown_machine", "no active machine with that id");
  }
  const machines = await guarded.ctx.store.listAccountMachines(owner.userId);
  // The caller's own active row sets the scope: its room, and only inside
  // its account. No active row of its own any more (revoked between the two
  // reads) or no room: an empty list — never the whole account. (No word on
  // orders either: nothing of them was read for this answer.)
  const own = machines.find((m) => m.installationId === guarded.installationId && m.status === "active");
  if (!own || own.roomId === null) return jsonOk({ machines: [], updateOrders: false, browsers: [], browsersReadable: true });
  const room = own.roomId;
  const listed = machines.filter((m) => m.status === "active" && m.roomId === room);
  // Each machine's app version and its update order (0017, app repo ADR-026):
  // a SECOND query, joined here, so the list's own query is unchanged. A
  // machine reads its own row's order off this list. Without the table — a
  // database the migration has not reached — the list is still answered,
  // without them, the event says so, and `updateOrders` is false: no app
  // then sends the heartbeat fields that would be written to that table.
  const updates = new Map<string, MachineUpdateRecord>();
  let updatesReadable = true;
  try {
    for (const rec of await guarded.ctx.store.listMachineUpdates(listed.map((m) => m.installationId))) {
      updates.set(rec.installationId, rec);
    }
  } catch {
    updatesReadable = false;
    logEvent("error", { event: "account_machine_updates_unreadable" });
  }
  // The browsers signed into the caller's account for this room (0018) —
  // a second query, read here and joined below, so a browser is never a row
  // of `machines`. A failing extra must never break the directory: on any
  // error the list is empty, `browsersReadable` says so, and the event says
  // so — the same word `updateOrders` is for the update rows.
  let browsers: BrowserIdentityRecord[] = [];
  let browsersReadable = true;
  try {
    browsers = await guarded.ctx.store.listAccountBrowsers(owner.userId, room, guarded.ctx.now());
  } catch {
    browsersReadable = false;
    logEvent("error", { event: "account_browsers_unreadable" });
  }
  const iso = (ms: number) => new Date(ms).toISOString();
  return jsonOk({
    // Said while their rows could be read, for the apps: this account server
    // keeps update orders, so an app may send the two heartbeat fields that
    // belong to them.
    updateOrders: updatesReadable,
    machines: listed.map((m) => {
      const rec = updates.get(m.installationId);
      return {
        installationId: m.installationId,
        label: m.label,
        lastSeenAt: m.lastSeenAt === null ? null : iso(m.lastSeenAt),
        signalingDeviceId: m.signalingDeviceId,
        roomId: m.roomId,
        // The machine's chat identity (0015): how the machines of the room
        // address its chat node — a direct message to its agent.
        chatPeerId: m.chatPeerId,
        chatPeerProof: m.chatPeerProof,
        appVersion: rec?.appVersion ?? null,
        // The machine's last order, from the moment one is made; null when
        // there is none. An order is waiting while takenAt is null.
        updateOrder:
          rec && rec.orderedAt !== null
            ? {
                orderedAt: iso(rec.orderedAt),
                orderedBy: rec.orderedBy,
                version: rec.orderedVersion,
                takenAt: rec.takenAt === null ? null : iso(rec.takenAt),
                state: rec.state,
                note: rec.note,
                reportedAt: rec.reportedAt === null ? null : iso(rec.reportedAt),
              }
            : null,
      };
    }),
    // The browsers of the room (0018). The proof is the browser's own
    // signature over "DeepMulti-browser-own-v1|<peerId>|<roomId>|<proofTsMs>"
    // — the server checked it when it was registered; an app checks it again.
    // seenAtMs is when this browser last asked for its session.
    // `browsersReadable` false means this list was not read, not that it is
    // empty: an app keeps the one it had.
    browsersReadable,
    browsers: browsers.map((b) => ({
      peerId: b.peerId,
      publicKeyB64: b.publicKeyB64,
      name: b.name,
      roomId: b.roomId,
      proofTsMs: b.proofAt,
      proofSigB64: b.proofSigB64,
      seenAtMs: b.seenAt,
    })),
  });
}
