// GET /api/v1/stats — public counters for the landing page (Phase I1;
// downloads + accounts added 2026-12-20, owner directive: the site shows
// real download numbers — website clicks and the app's own self-updates
// through the same counted route — and the account count).
// Counts only, content-blind by construction: no peer ids, addresses,
// account names or ids are exposed. Rate class: 120 req/min/IP shared
// with /health + /catalog (F5).

import { getTrackerContext } from "@/lib/context";
import { jsonError, jsonOk } from "@/lib/errors";
import { clientIpOf } from "@/lib/ratelimit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const ctx = getTrackerContext();
  const ip = clientIpOf(req);
  if (!ctx.limiter.hit(`public:${ip}`, ctx.limits.publicPerIp)) {
    return jsonError(429, "rate_limited", "rate limit exceeded", true);
  }
  const [peersOnline, byProfile, downloads, clientsServed, accounts] = await Promise.all([
    ctx.store.countOnlinePeers(),
    ctx.store.countOnlinePeersByProfile(),
    ctx.store.downloadCounts(),
    ctx.store.clientServesTotal(),
    ctx.store.countAccounts(),
  ]);
  const models = Object.entries(byProfile).map(([profileId, peers]) => ({ profileId, peers }));
  // clientsServed: every installer download (any OS) + every self-update
  // counts as one client served (owner directive 2026-10-17). downloadsTotal
  // is the same number under the landing page's own name.
  return jsonOk({ peersOnline, models, downloads, clientsServed, downloadsTotal: clientsServed, accounts });
}
