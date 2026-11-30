// GET /api/hub/room/{roomId} — fetch the current host record of a room
// (OnlyHumans hub port, ADR-013 D4; hub.rs `lookup_room`). Returns the stored
// record VERBATIM (opaque); the client re-verifies signature + key→host binding.
// 404 when nobody hosts / TTL expired — hub.rs maps that to None.
//
// Gated by the account row on THIS copy (ADR-019 in the DeepMulti repo,
// 2026-11-30; ADR-046): the request is a SIGNED device request with a live
// session (guardPeerGet — the MSP1 envelope against the key registered at
// /auth/device/start), and the caller's ACTIVE account row must hold this very
// roomId, the room its heartbeat reported. A room id can be computed only by a
// machine of the account, so a public lookup let one try room words one by one
// — about 120 a minute, each "is this room live?" — around the ten-moves
// bound, which limits the machine directory alone. A caller not in the room
// (in no room, revoked, never bound) gets EXACTLY the answer of a room nobody
// hosts, so the two cannot be told apart. The OnlyHumans standalone hub is a
// separate deployment and is unchanged.

import { getTrackerContext } from "@/lib/context";
import { jsonError, jsonErrorFor, jsonOk } from "@/lib/errors";
import { guardHubStore, guardPeerGet } from "@/lib/guard";
import { ROOM_ID_PATTERN } from "@/lib/hub-schemas";
import { clientIpOf } from "@/lib/ratelimit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  req: Request,
  { params }: { params: Promise<{ roomId: string }> },
): Promise<Response> {
  const hub = guardHubStore();
  if (!hub.ok) return hub.response;
  const ctx = getTrackerContext();
  const ip = clientIpOf(req);
  if (!ctx.limiter.hit(`public:${ip}`, ctx.limits.publicPerIp)) {
    return jsonError(429, "rate_limited", "rate limit exceeded", true);
  }
  // A signed device request with a live session; the guard's own 401/400
  // answers a request that is not one.
  const guarded = await guardPeerGet(req);
  if (!guarded.ok) return guarded.response;
  const { roomId } = await params;
  if (!ROOM_ID_PATTERN.test(roomId)) {
    return jsonErrorFor("invalid_body", "bad room id");
  }
  // Only a machine the account server knows to be IN this room is answered
  // about it. Every other caller gets what a room nobody hosts gets, body
  // included — accountMachineRoom answers null (no room) and undefined (no
  // active binding) alike, never an id, so none of them can match.
  if ((await ctx.store.accountMachineRoom(guarded.installationId)) !== roomId) {
    return jsonError(404, "unknown_request", "no host record");
  }
  const record = await hub.store.getRoom(roomId);
  if (!record) {
    return jsonError(404, "unknown_request", "no host record");
  }
  return jsonOk(record);
}
