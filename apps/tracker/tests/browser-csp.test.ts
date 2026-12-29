// The browser client's own Content-Security-Policy (next.config.mjs): the
// page derives the account key with hash-wasm — a WebAssembly module — and a
// browser refuses to compile one unless the policy names 'wasm-unsafe-eval'.
// Found by opening the page in a real browser (2026-12-27): every test
// passed and the sign-in said "The room's key could not be made in this
// browser — sign in again." So the policy's text is pinned here, where a
// change to it is seen. Since 2026-12-30 the LANDING carries one loosening —
// the World Bank's API, for the world population counter — so its text is
// pinned too: derived from /remote's by replacing the one directive.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const config = readFileSync(fileURLToPath(new URL("../next.config.mjs", import.meta.url)), "utf8");
const sources = (directive: string): string[] =>
  (new RegExp(`"${directive} ([^"]*)"`).exec(config)?.[1] ?? "").split(/\s+/).filter(Boolean);

describe("the browser client's Content-Security-Policy", () => {
  it("lets WebAssembly compile — the account key is made with it — and evaluates no script", () => {
    const script = sources("script-src");
    expect(script).toContain("'self'");
    expect(script).toContain("'wasm-unsafe-eval'");
    // 'unsafe-eval' would open the page to script evaluation; only the
    // WebAssembly source is given.
    expect(script).not.toContain("'unsafe-eval'");
  });

  it("connects to this site only, loads its own styles, and is never framed", () => {
    // The client's policy is the FIRST connect-src in the file; the
    // landing's own (loosened) text sits below it, so this pin stays the
    // client's — it must never be loosened for the landing's sake.
    expect(sources("connect-src")).toEqual(["'self'"]);
    expect(sources("style-src")).toEqual(["'self'"]);
    expect(sources("frame-ancestors")).toEqual(["'none'"]);
    expect(sources("object-src")).toEqual(["'none'"]);
  });

  it("is on /remote and on the landing, and nowhere else: the account pages carry none", () => {
    // The landing since its sign-in box (ADR-049, 2026-12-27): the box moves
    // the page to /remote WITHOUT leaving the document, so the browser
    // client's first moments run in the landing's document — and /remote's
    // "never framed" would not have held there without the same policy.
    const scoped = [...config.matchAll(/source: "([^"]+)"/g)].map((m) => m[1]);
    expect(scoped).toEqual(["/remote", "/remote/:path*", "/"]);
    // /remote's two routes keep the client's policy; the landing carries
    // its own.
    expect([...config.matchAll(/value: (REMOTE_CSP)/g)].map((m) => m[1])).toHaveLength(2);
    expect([...config.matchAll(/value: (LANDING_CSP)/g)].map((m) => m[1])).toHaveLength(1);
  });

  it("the landing's policy is /remote's with ONE loosening: the World Bank's API, in connect-src alone", () => {
    // One policy text for the client, written once.
    expect(config.match(/^const REMOTE_CSP = \[/gm)).toHaveLength(1);
    // The landing's text is DERIVED from it by replacing the one directive
    // — never written again, so the two cannot drift apart.
    const landing = /const LANDING_CSP = REMOTE_CSP\.replace\([\s\S]*?\);/.exec(config)?.[0] ?? "";
    expect(landing).toContain("connect-src 'self' https://api.worldbank.org");
    expect(landing).toContain('"connect-src \'self\'",');
  });
});
