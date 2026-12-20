// I5: counted installer downloads at /api/download/<file> + stats exposure.
// 2026-12-20: the route serves the Deeparzak artifact folder (public/download)
// and counts one per download — a browser GET (no Range) and the app's own
// segmented engine alike; the engine's HEAD probe and mid-file segments
// never count.

import { beforeEach, describe, expect, it } from "vitest";
import * as downloadRoute from "@/app/api/download/[file]/route";
import * as statsRoute from "@/app/api/v1/stats/route";
import { makeRig } from "./helpers";

let rig: ReturnType<typeof makeRig>;

beforeEach(() => {
  rig = makeRig();
});

// The installer shipped in this workspace (public/download — gitignored):
// present locally, absent on CI runners; every count test tolerates both.
const REAL = "Deeparzak-0.16.3-x64-setup.exe";

const req = (file: string, init?: { method?: string; headers?: Record<string, string> }) =>
  new Request(`http://tracker.local/api/download/${file}`, init);
const ctx = (file: string) => ({ params: Promise.resolve({ file }) });

const stats = async () =>
  (await (await statsRoute.GET(new Request("http://tracker.local/api/v1/stats"))).json()) as {
    downloads: Record<string, number>;
    downloadsTotal: number;
  };

describe("I5 GET/HEAD /api/download/<file>", () => {
  it("rejects non-installer and traversal names", async () => {
    for (const bad of ["../config.json", "notes.txt", "a/b.exe", ".exe"]) {
      const res = await downloadRoute.GET(req(bad), ctx(bad));
      expect(res.status, bad).toBe(400);
    }
  });

  it("404s for installer-shaped names that do not exist on disk", async () => {
    const file = "ModelSwarm-9.9.9-nope.exe";
    const res = await downloadRoute.GET(req(file), ctx(file));
    expect(res.status).toBe(404);
  });

  it("counts and redirects when the file exists", async () => {
    const res = await downloadRoute.GET(req(REAL), ctx(REAL));
    expect([302, 404]).toContain(res.status); // 302 locally; 404 on runners without artifacts
    if (res.status === 302) {
      expect(res.headers.get("location")).toContain(`/download/${REAL}`);
      const body = await stats();
      expect(body.downloads[REAL]).toBe(1);
      expect(body.downloadsTotal).toBe(1);
    }
  });

  it("counts one per download: the engine's HEAD probe and mid-file segments never count", async () => {
    const first = await downloadRoute.GET(req(REAL), ctx(REAL)); // a browser click: no Range
    if (first.status !== 302) return; // artifact absent on this runner
    // The app's segmented engine: a HEAD probe, a mid-file segment, then the
    // segment that starts at byte 0 — only that last one is a download.
    await downloadRoute.HEAD(new Request(`http://tracker.local/api/download/${REAL}`, { method: "HEAD" }), ctx(REAL));
    await downloadRoute.GET(req(REAL, { headers: { range: "bytes=1172392-2344784" } }), ctx(REAL));
    await downloadRoute.GET(req(REAL, { headers: { range: "bytes=0-1172391" } }), ctx(REAL));
    const body = await stats();
    expect(body.downloads[REAL]).toBe(2);
    expect(body.downloadsTotal).toBe(2);
  });

  it("bump + read roundtrip through the store", async () => {
    expect(await rig.store.bumpDownloadCount("x.deb")).toBe(1);
    expect(await rig.store.bumpDownloadCount("x.deb")).toBe(2);
    expect(await rig.store.downloadCounts()).toEqual({ "x.deb": 2 });
  });

  it("rate-limits per IP at the public class (T4: unthrottled counted DB writes otherwise)", async () => {
    const file = "ModelSwarm-9.9.9-flood.exe"; // name-shaped; 404s are fine — the limit fires first
    let lastStatus = 200;
    for (let i = 0; i < 121; i += 1) {
      const res = await downloadRoute.GET(
        req(file, { headers: { "x-forwarded-for": "203.0.113.140" } }),
        ctx(file),
      );
      lastStatus = res.status;
      if (lastStatus === 429) break;
    }
    expect(lastStatus).toBe(429);
    const body = (await downloadRoute
      .GET(req(file, { headers: { "x-forwarded-for": "203.0.113.140" } }), ctx(file))
      .then((r) => r.json())) as {
      error: { code: string; retryable: boolean };
    };
    expect(body.error.code).toBe("rate_limited");
    expect(body.error.retryable).toBe(true);
  });
});
