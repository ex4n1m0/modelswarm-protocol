// POST /api/v1/account/machines/[installationId]/heartbeat — signed machine
// liveness + contact info for the account layer: touches last_seen_at
// (migration 0009), sets or clears the signaling mailbox mapping and
// auto-fills an unnamed label from the display name (migration 0011), and
// sets or clears the machine's room — the id the app derives from the room
// word, never the word itself (migration 0013) — on the installation's
// ACTIVE account_machines row. Auth is exactly the peer-route stack (MSP1
// envelope + the 24h x-msp-session from auth/device/complete,
// guardPeerRequest); rate limiting is the house per-installation peer
// bucket — nothing new. The body is {} or the optional contact fields.
// Mismatched path id, no active binding, and revoked machines all answer
// the same 404 unknown_machine (no existence oracle).
//
// ADR-046: an accepted heartbeat also moves the caller's session expiry
// ACCOUNT_SESSION_TTL_MS ahead (a signed-in account machine stays signed in)
// and returns that expiry, so the client can refresh the copy it keeps.
//
// A room CHANGE is bounded (migration 0014): a machine may move at most
// ROOM_MOVES_PER_HOUR times per fixed ROOM_MOVES_WINDOW_MS window, because
// a room id can be computed only by a machine of the account and "move in,
// read the directory" is otherwise a way to try room words one by one. A
// move over the limit is NOT taken — the row keeps its room — but the
// heartbeat is otherwise an ordinary one: 200, last_seen_at touched, the
// session extended. A body that carried roomId is answered with
// roomAccepted: whether the stored room is now the one it asked for (a
// repeat of the stored room counts as accepted; a refused move as false). A
// body without roomId gets no such field — nothing was asked. A LEAVE
// (roomId: null) is always taken and never counts against the window: a
// refused one would tell a caller nothing, and would keep a machine in a
// room its user believes it has left.
//
// 2026-12-20: a heartbeat may carry `label` — the machine's own name for
// itself, which the app says while its Settings on that machine hold a name
// the account has not heard. It is SET (the website's rename write, for the
// account the machine is bound to), not only filled in: displayName still
// names an unnamed row, and never renames a named one.

import { ACCOUNT_SESSION_TTL_MS } from "@/lib/constants";
import { jsonErrorFor, jsonOk, logEvent } from "@/lib/errors";
import { guardPeerRequest } from "@/lib/guard";
import { MachineHeartbeatSchema } from "@/lib/schemas";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(
  req: Request,
  { params }: { params: Promise<{ installationId: string }> },
): Promise<Response> {
  const guarded = await guardPeerRequest(req, MachineHeartbeatSchema);
  if (!guarded.ok) return guarded.response;
  const { installationId } = await params;
  // The guard already proved session.installationId === envelope's; the path
  // must name the SAME installation. Equality with the schema-validated
  // envelope id (base58, 8-64 chars) also shape-gates the path param before
  // any store call — oversized garbage can never reach Pg's varchar(64).
  if (guarded.envelope.installationId !== installationId) {
    return jsonErrorFor("unknown_machine", "no active machine with that id");
  }
  const now = guarded.ctx.now();
  // 2026-12-20: a heartbeat that carries `label` SETS the machine's name —
  // by the same write the website's rename route makes, for the account this
  // machine is bound to. The contact update only fills an unnamed row.
  // appVersion and update (2026-12-22, app repo ADR-026) are kept apart too:
  // they go to the machine's update row, not to this contact write.
  const { label, appVersion, update, ...contact } = guarded.body;
  const touched = await guarded.ctx.store.updateMachineContact(installationId, contact, now);
  if (!touched) {
    return jsonErrorFor("unknown_machine", "no active machine with that id");
  }
  // The machine's version, and its last word on its update order (0017):
  // kept apart from the contact write, and never allowed to fail the
  // heartbeat — a database the migration has not reached has no table for
  // them, and a heartbeat refused here would end every session in a day.
  // The note is the machine's own text, bounded by the schema, shown as text.
  try {
    if (appVersion !== undefined) {
      await guarded.ctx.store.setMachineAppVersion(installationId, appVersion);
    }
    if (update !== undefined) {
      await guarded.ctx.store.reportMachineUpdate(
        installationId,
        { state: update.state, note: update.note ?? null, orderMs: update.order ?? null },
        now,
      );
    }
  } catch {
    logEvent("error", { event: "account_machine_update_unstored", installationId });
  }
  if (label !== undefined) {
    const owner = await guarded.ctx.store.getActiveAccountForInstallation(installationId);
    if (owner) {
      await guarded.ctx.store.setAccountMachineLabel(owner.userId, installationId, label);
      // The same entry the website's rename route writes, and who made it.
      logEvent("info", { event: "account_machine_label", userId: owner.userId, installationId, by: "heartbeat" });
    }
  }
  const sessionExpiresAt = now + ACCOUNT_SESSION_TTL_MS;
  await guarded.ctx.store.extendSession(guarded.sessionToken, now, sessionExpiresAt);
  // Only a body that named a room is told whether it got it: the stored room
  // of the active row, read back after the update (0014). A refused move
  // answers false; the heartbeat itself succeeded all the same.
  const asked = guarded.body.roomId;
  const roomAccepted = asked === undefined ? undefined : (await guarded.ctx.store.accountMachineRoom(installationId)) === asked;
  return jsonOk({
    seenAt: new Date(now).toISOString(),
    sessionExpiresAt: new Date(sessionExpiresAt).toISOString(),
    ...(roomAccepted === undefined ? {} : { roomAccepted }),
  });
}
