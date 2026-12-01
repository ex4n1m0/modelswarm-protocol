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

import { jsonErrorFor, jsonOk } from "@/lib/errors";
import { guardPeerGet } from "@/lib/guard";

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
  // reads) or no room: an empty list — never the whole account.
  const own = machines.find((m) => m.installationId === guarded.installationId && m.status === "active");
  if (!own || own.roomId === null) return jsonOk({ machines: [] });
  const room = own.roomId;
  return jsonOk({
    machines: machines
      .filter((m) => m.status === "active" && m.roomId === room)
      .map((m) => ({
        installationId: m.installationId,
        label: m.label,
        lastSeenAt: m.lastSeenAt === null ? null : new Date(m.lastSeenAt).toISOString(),
        signalingDeviceId: m.signalingDeviceId,
        roomId: m.roomId,
        // The machine's chat identity (0015): how the machines of the room
        // address its chat node — a direct message to its agent.
        chatPeerId: m.chatPeerId,
        chatPeerProof: m.chatPeerProof,
      })),
  });
}
