// GET /api/v1/stats — public counters for the landing page (Phase I1;
// downloads + accounts added 2026-12-20, owner directive: the site shows
// real download numbers — website clicks and the app's own self-updates
// through the same counted route — and the account count). Since
// 2026-12-28 it also says how the sign-up stands (ADR-053): `signupOpen`,
// and — while it is open — how many of the first open accounts are left
// (`openSeatsLeft` of `openSeatsTotal`), the same context the signup route
// enforces, so the landing cannot drift from the policy. Counts only,
// content-blind by construction: no peer ids, addresses, account names or
// ids are exposed. Rate class: 120 req/min/IP shared with /health +
// /catalog (F5).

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
  // The sign-up policy (ADR-053): the first `accountOpenSeats` accounts are
  // open, then an invite code is needed; the same numbers the signup route
  // compares. A seat is left while the account count is BELOW the limit —
  // never a negative remainder, whatever a mis-set limit says.
  const signupOpen = ctx.accountSignupOpen;
  const openSeatsLeft = signupOpen ? Math.max(0, ctx.accountOpenSeats - accounts) : null;
  const openSeatsTotal = signupOpen ? ctx.accountOpenSeats : null;
  return jsonOk({
    peersOnline,
    models,
    downloads,
    clientsServed,
    downloadsTotal: clientsServed,
    accounts,
    signupOpen,
    openSeatsLeft,
    openSeatsTotal,
  });
}
