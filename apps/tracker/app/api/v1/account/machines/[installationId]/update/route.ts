// POST /api/v1/account/machines/[installationId]/update — one machine of the
// account orders an update for another (migration 0017, app repo ADR-026).
//
// The owner's ruling (2026-12-22): every machine of an account is one
// owner's — any of them may order an update for any other, and that machine
// updates at once, with nobody at it.
//
// Auth is exactly the other machine routes' stack (guardPeerRequest: the
// MSP1 signed envelope + the x-msp-session from auth/device/complete, the
// body cap, the per-installation rate bucket), behind the content-type
// gate. WHO may order for WHOM is not decided here but inside the one
// statement that writes (store.orderMachineUpdate): the target in the path
// and the signing machine must both be active rows of one account. A
// machine ordering itself is refused here (400) — its own person has the
// banner.
//
// The order carries nothing that is executed anywhere. The body may name
// the version the ordering machine had seen; it is stored to be shown. The
// machine that takes the order installs what the site's manifest names and
// checks by size and SHA-256, exactly as its own person's two presses do.
//
// An unknown target, a machine of another account, a revoked one, and a
// caller with no active binding all answer the same 404 unknown_machine (no
// existence oracle).

import { jsonError, jsonErrorFor, jsonOk, logEvent } from "@/lib/errors";
import { guardPeerRequest, requireJsonContentType } from "@/lib/guard";
import { BASE58_ID_PATTERN, MachineUpdateOrderSchema } from "@/lib/schemas";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(
  req: Request,
  { params }: { params: Promise<{ installationId: string }> },
): Promise<Response> {
  const contentType = requireJsonContentType(req);
  if (contentType) return contentType;
  const guarded = await guardPeerRequest(req, MachineUpdateOrderSchema);
  if (!guarded.ok) return guarded.response;
  const { installationId } = await params;
  // Shape-gate the path param before any store call: oversized garbage must
  // never reach Postgres' varchar(64) (a 500), and Memory and Pg must agree.
  if (!BASE58_ID_PATTERN.test(installationId)) {
    return jsonErrorFor("unknown_machine", "no active machine with that id");
  }
  if (installationId === guarded.installationId) {
    return jsonErrorFor("invalid_body", "a machine does not order its own update");
  }
  let outcome;
  try {
    outcome = await guarded.ctx.store.orderMachineUpdate(
      installationId,
      guarded.installationId,
      guarded.body.version ?? null,
      guarded.ctx.now(),
    );
  } catch {
    // The order's table is not there (a database the migration has not
    // reached): said so, not a 500 — and the directory does not advertise
    // orders while it cannot read that table.
    logEvent("error", { event: "account_machine_update_order_failed", by: guarded.installationId, installationId });
    return jsonError(503, "orders_unavailable", "update orders are not available on this server", true);
  }
  if (outcome === "not_allowed") {
    logEvent("warn", { event: "account_machine_update_refused", reason: outcome, by: guarded.installationId, installationId });
    return jsonErrorFor("unknown_machine", "no active machine with that id");
  }
  if (outcome === "too_soon") {
    // An order made again inside the minute for the same machine: nothing
    // was made, and the one that stands is not the caller's to restart.
    logEvent("info", { event: "account_machine_update_refused", reason: outcome, by: guarded.installationId, installationId });
    return jsonErrorFor(
      "order_too_soon",
      "an update was ordered for that machine less than a minute ago",
      true,
    );
  }
  logEvent("info", {
    event: "account_machine_update_ordered",
    by: guarded.installationId,
    installationId,
  });
  return jsonOk({
    ordered: true,
    target: installationId,
    orderedBy: guarded.installationId,
    version: guarded.body.version ?? null,
  });
}
