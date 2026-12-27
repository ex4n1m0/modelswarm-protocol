// GET /api/v1/account/browser/session — what a browser signed into the
// website needs to take part in its account's room (migration 0018): the
// account's user name as the server spells it, eight characters of the
// account's room (never its id), the browser's own registered identity, who
// hosts the browser's room at the hub, and the account's computers that are
// in that room. Nothing here adds a browser to the account's machines, and
// nothing here is a secret: no session token, no signaling id, no key but
// public ones, no room id.
//
//   200 {userName, roomSuffix, browser, roomHost, machines}
//   401 unauthorized | 429 rate_limited
//
// COOKIE ONLY. A page of this website has the msw_session cookie and cannot
// read it; it holds no token for a Bearer header, so none is looked at
// (requireAccountUserByCookie). A cross-site page cannot read this answer
// (no CORS), and the answer is never cached (no-store).
//
// NO ROOM ID (ADR-046, "The website is not room-scoped"): a person's session
// is never given the full id of a room — a full id is all a still-bound
// machine needs to name itself into a room it was moved out of — and this
// route is no exception. roomSuffix is the last eight characters of the
// account's room as the server knows it: the room of its most recently heard
// active computer, or null while no active computer of the account is in a
// room — as the dashboard's machine list gives it. The browser needs no
// more: it derives its room from the password, off-line, and registers for
// it (POST /api/v1/account/browser/register).
//
// WHAT roomSuffix IS, AND WHAT IT IS NOT. It is what the server has HEARD:
// the room id a computer of the account reported in its heartbeat, the only
// writer of it (ADR-046, 0013). It is never the room a browser registered
// for — that is the browser's own word about itself, which nothing here can
// check. So the two can disagree, and after a password change they do. A
// computer derives its room at sign-in, from the password it signed in with
// (the app's account_key_for; lib/browser/account-key.ts is the browser's
// counterpart), and a browser signed in with a NEW password derives the new
// room; but the server hears of that room from no computer until each signs
// in again. Right after the admin reset, which ends every binding, it hears
// none at all and roomSuffix is null; what it last heard under the old
// password is the PREVIOUS room. That is the expected state in that window,
// and the right one: a browser whose room does not match must not go on
// there, as its computers are not in it. Nobody should "fix" it by answering
// the browser's registered room instead.
//
// machines are the account's ACTIVE computers in the room the browser DID
// register for (the session's stored room), none before it has registered:
// the counterpart of the machine directory, which shows a machine the
// browsers registered for ITS room. roomHost is the hub's record of that
// same registered room — answered only while an active computer of this user
// is in it, the hub's own rule (GET /api/hub/room/{roomId}) carried over to
// the person's session, so that this route is no way to ask whether rooms
// are live.
//
// Each answer also says the browser was seen, when an identity is registered
// on the session: chat_seen_at is moved to now, at most once a minute
// (BROWSER_SEEN_STAMP_MS — every stamp is a write the database is billed
// for), so an app that sees it fresh knows a browser is around and checks
// its mailbox more often.

import { getTrackerContext } from "@/lib/context";
import { jsonError, jsonErrorFor, jsonOk, logEvent, noStore } from "@/lib/errors";
import { guardHubStore } from "@/lib/guard";
import { clientIpOf } from "@/lib/ratelimit";
import { requireAccountUserByCookie } from "@/lib/account-auth";
import type { AccountMachineRecord } from "@/lib/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** A computer is online while it heartbeated inside this window — the
 *  dashboard's (app/account/page.tsx), so the website says one thing; and
 *  the app's own (0.22.0: its list, which carries the stamp, is read every
 *  sixty seconds, so a healthy computer's stamp can be two minutes old —
 *  before, all three said two minutes). */
const ONLINE_WINDOW_MS = 150_000;

/** What the website says of a room: the last eight characters of its id —
 *  the dashboard's machine list's rule (app/account/page.tsx), so the
 *  website says one thing. Never more (ADR-046). */
const ROOM_SUFFIX_LENGTH = 8;

/** The account's room as the server knows it: the room of its most recently
 *  heard active computer — where its computers are, should they sit in more
 *  than one room — or null while none of them is in a room. A computer that
 *  was never heard under its binding counts as the oldest. */
function accountRoomOf(active: AccountMachineRecord[]): string | null {
  let newest: AccountMachineRecord | null = null;
  for (const m of active) {
    if (m.roomId === null) continue;
    if (newest === null || (m.lastSeenAt ?? -1) > (newest.lastSeenAt ?? -1)) newest = m;
  }
  return newest?.roomId ?? null;
}

/** Who hosts a room, as the hub's record says — and nothing else of the
 *  record. An extra this answer does without: a hub that is not configured,
 *  unreachable or empty leaves roomHost null and the rest of the answer
 *  standing (the event says which). */
async function roomHostOf(roomId: string): Promise<{ peerId: string; publicKeyB64: string } | null> {
  try {
    const hub = guardHubStore();
    if (!hub.ok) return null;
    const record = await hub.store.getRoom(roomId);
    return record ? { peerId: record.host_peer_id, publicKeyB64: record.host_public_key_b64 } : null;
  } catch {
    logEvent("error", { event: "account_browser_room_host_unreadable" });
    return null;
  }
}

export async function GET(req: Request): Promise<Response> {
  const ctx = getTrackerContext();
  // Every open browser client asks for its session again and again, so the
  // route has a bucket of its own — per IP, at the public class's size
  // (120/min). The account routes' shared 20/min bucket would be spent by one
  // polling browser, for everyone behind the same address with it. Counted
  // before any store read, as every bucket is.
  if (!ctx.limiter.hit(`browser-session:${clientIpOf(req)}`, ctx.limits.publicPerIp)) {
    return jsonError(429, "rate_limited", "rate limit exceeded", true);
  }
  const auth = await requireAccountUserByCookie(req, ctx);
  if (!auth.ok) return auth.response;

  const user = await ctx.store.getAccountUserById(auth.userId);
  if (!user) {
    return jsonErrorFor("unauthorized", "account session required");
  }

  const now = ctx.now();
  const active = (await ctx.store.listAccountMachines(auth.userId)).filter((m) => m.status === "active");
  // The full id is this route's to work with and the answer's to withhold.
  const roomSuffix = accountRoomOf(active)?.slice(-ROOM_SUFFIX_LENGTH) ?? null;
  // The browser's identity, when this session registered one — read, and
  // its seen-stamp moved if that is a minute old.
  const browser = await ctx.store.browserIdentityOf(auth.token, now);
  const inRoom = browser === null ? [] : active.filter((m) => m.roomId === browser.roomId);
  // Each computer's app version (0017): kept apart from the machines list, as
  // the directory keeps it, and never allowed to fail this answer.
  const versions = new Map<string, string>();
  try {
    for (const rec of await ctx.store.listMachineUpdates(inRoom.map((m) => m.installationId))) {
      if (rec.appVersion !== null) versions.set(rec.installationId, rec.appVersion);
    }
  } catch {
    logEvent("error", { event: "account_browser_updates_unreadable" });
  }
  // The host of the browser's own room, and only while an active computer of
  // this user is in it (see above) — never before the browser has a room.
  const roomHost =
    browser !== null && active.some((m) => m.roomId === browser.roomId)
      ? await roomHostOf(browser.roomId)
      : null;

  // No cache may keep one person's answer for another.
  return noStore(
    jsonOk({
      userName: user.userName,
      roomSuffix,
      browser:
        browser === null
          ? null
          : {
              peerId: browser.peerId,
              publicKeyB64: browser.publicKeyB64,
              name: browser.name,
              expiresAtMs: browser.expiresAt,
            },
      roomHost,
      machines: inRoom.map((m) => ({
        installationId: m.installationId,
        label: m.label,
        online: m.lastSeenAt !== null && now - m.lastSeenAt < ONLINE_WINDOW_MS,
        // The machine's chat identity (0015): how the room addresses its agent.
        chatPeerId: m.chatPeerId,
        chatPeerProof: m.chatPeerProof,
        appVersion: versions.get(m.installationId) ?? null,
      })),
    }),
  );
}
