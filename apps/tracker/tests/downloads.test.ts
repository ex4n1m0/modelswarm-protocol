// I5: counted installer downloads at /api/download/<file> + stats exposure.
// 2026-12-20: the route serves the Deeparzak artifact folder (public/download)
// and counts one per download — a browser GET (no Range) and the app's own
// segmented engine alike; the engine's HEAD probe and mid-file segments
// never count.

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import * as downloadRoute from "@/app/api/download/[file]/route";
import * as statsRoute from "@/app/api/v1/stats/route";
import { makeRig } from "./helpers";

let rig: ReturnType<typeof makeRig>;

beforeEach(() => {
  rig = makeRig();
});

// The redirect's address is tested on a file made for it: on every runner.
const MADE = "Deeparzak-0.0.0-redirect-test.exe";
const MADE_PATH = join(process.cwd(), "public", "download", MADE);

beforeAll(() => {
  mkdirSync(dirname(MADE_PATH), { recursive: true });
  writeFileSync(MADE_PATH, "");
});

afterAll(() => {
  rmSync(MADE_PATH, { force: true });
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

  // 2026-12-27, the site behind a web server on the VM: the framework builds
  // a request's address from the address the site was STARTED on, so the
  // updater was sent to localhost. The redirect must follow the caller's name.
  describe("the redirect's address", () => {
    const started = `http://localhost:3211/api/download/${MADE}`; // as the framework builds it there

    it("is the name the caller used, not the address the site was started on", async () => {
      const res = await downloadRoute.GET(
        new Request(started, { headers: { host: "remote.deepflux.space", "x-forwarded-proto": "https" } }),
        ctx(MADE),
      );
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe(`https://remote.deepflux.space/download/${MADE}`);
    });

    it("trusts neither a Host that is not a plain name, nor a scheme that is not http's", async () => {
      const cases: { headers: Record<string, string>; location: RegExp }[] = [
        // a Host that could bend the address: the request's own host stands
        { headers: { host: "evil.example/download?x=" }, location: /^http:\/\/localhost:3211\/download\// },
        // the name is good, the scheme is not: the name stands, the request's own scheme with it
        {
          headers: { host: "remote.deepflux.space", "x-forwarded-proto": "javascript" },
          location: /^http:\/\/remote\.deepflux\.space\/download\//,
        },
      ];
      for (const { headers, location } of cases) {
        const res = await downloadRoute.GET(new Request(started, { headers }), ctx(MADE));
        expect(res.status, JSON.stringify(headers)).toBe(302);
        expect(res.headers.get("location"), JSON.stringify(headers)).toMatch(location);
      }
    });

    it("is the request's own address when no name is passed along (a local run)", async () => {
      const res = await downloadRoute.GET(new Request(`http://tracker.local/api/download/${MADE}`), ctx(MADE));
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe(`http://tracker.local/download/${MADE}`);
    });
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
