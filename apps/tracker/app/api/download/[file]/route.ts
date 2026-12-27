// GET/HEAD /api/download/<file> — counted installer download (Phase I5,
// rewired 2026-12-20 to the Deeparzak artifact layout and made the one
// path both kinds of download take: the landing page's button and the
// app's own updater (latest.json's url points here, ADR-008's same-host
// rule holds). Still website-convenience surface, not part of the msp-v1
// tracker contract (ADR-028 §1): increments the per-file counter and
// redirects to the static artifact under /download/. File names are
// strictly shaped and must exist on disk, so this can neither proxy
// arbitrary paths nor count phantom files. Rate-limited per IP at the
// public class (T4 hygiene: unthrottled DB writes + inflatable public
// counters otherwise).
//
// One download, one count. A browser GET carries no Range header. The
// app's segmented engine sends one HEAD probe (never counted) plus six
// ranged GETs per update — only the segment that starts at byte 0
// counts, so a self-update lands as exactly one download.

import { getTrackerContext } from "@/lib/context";
import { jsonError } from "@/lib/errors";
import { clientIpOf } from "@/lib/ratelimit";
import { existsSync } from "node:fs";
import { join } from "node:path";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*\.(exe|deb|AppImage|dmg)$/;
/** A plain host name, with a port at the most: nothing that could bend the
 *  address the redirect carries. */
const HOST_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?(?::\d{1,5})?$/;

async function serve(
  req: Request,
  ctx: { params: Promise<{ file: string }> },
  countable: boolean,
): Promise<Response> {
  const tracker = getTrackerContext();
  // Cheap rejections first, then the per-IP bucket, then the counted bump.
  const { file } = await ctx.params;
  if (!NAME_PATTERN.test(file)) {
    return jsonError(400, "invalid_body", "not a downloadable installer name", false);
  }
  if (!tracker.limiter.hit(`download:${clientIpOf(req)}`, tracker.limits.publicPerIp)) {
    return jsonError(429, "rate_limited", "rate limit exceeded; retry after the current window", true);
  }
  const publicDir = join(process.cwd(), "public", "download");
  if (!existsSync(join(publicDir, file))) {
    return jsonError(404, "unknown_profile", "no such installer", false);
  }
  if (countable) {
    const range = req.headers.get("range");
    if (!range || /^bytes=0-/i.test(range.trim())) {
      await tracker.store.bumpDownloadCount(file);
    }
  }
  // Same-origin redirect, to the name the CALLER used. A request's address,
  // as the framework builds it, is the address the site was STARTED on —
  // behind a web server that is the web server's own (found live on the VM
  // on 2026-12-27: the updater was sent to localhost). The caller's name
  // travels in the Host header. A Host that is not a plain name, and a
  // forwarded scheme that is not http or https, are not trusted: then the
  // request's own address stands.
  const own = new URL(req.url);
  const callerHost = req.headers.get("host") ?? "";
  const host = HOST_PATTERN.test(callerHost) ? callerHost : own.host;
  const forwarded = req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() ?? "";
  const scheme = forwarded === "http" || forwarded === "https" ? forwarded : own.protocol.slice(0, -1);
  return Response.redirect(`${scheme}://${host}/download/${file}`, 302);
}

export async function GET(
  req: Request,
  ctx: { params: Promise<{ file: string }> },
): Promise<Response> {
  return serve(req, ctx, true);
}

// The app's download engine probes with HEAD before its ranged GETs —
// answered, never counted.
export async function HEAD(
  req: Request,
  ctx: { params: Promise<{ file: string }> },
): Promise<Response> {
  return serve(req, ctx, false);
}
