// The browser client's own Content-Security-Policy (next.config.mjs): the
// page derives the account key with hash-wasm — a WebAssembly module — and a
// browser refuses to compile one unless the policy names 'wasm-unsafe-eval'.
// Found by opening the page in a real browser (2026-12-27): every test
// passed and the sign-in said "The room's key could not be made in this
// browser — sign in again." So the policy's text is pinned here, where a
// change to it is seen. Since ADR-054 (2026-12-30) the landing carries NO
// policy again — its sign-in box is gone, so no client code ever runs in
// the landing's document.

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
    expect(sources("connect-src")).toEqual(["'self'"]);
    expect(sources("style-src")).toEqual(["'self'"]);
    expect(sources("frame-ancestors")).toEqual(["'none'"]);
    expect(sources("object-src")).toEqual(["'none'"]);
  });

  it("is on /remote alone: the landing and the details page carry none", () => {
    // The landing carried the same policy while its sign-in box (ADR-049)
    // moved the page to /remote without leaving the document. The box is
    // gone since ADR-054: the landing has no script of its own and keeps no
    // policy; every way into /remote is a fresh document load under
    // /remote's own header.
    const scoped = [...config.matchAll(/source: "([^"]+)"/g)].map((m) => m[1]);
    expect(scoped).toEqual(["/remote", "/remote/:path*"]);
    expect([...config.matchAll(/value: (REMOTE_CSP)/g)].map((m) => m[1])).toHaveLength(2);
    expect(config).not.toMatch(/LANDING_CSP|DETAILS_CSP/);
  });

  it("is written once, and nowhere else", () => {
    expect(config.match(/^const REMOTE_CSP = \[/gm)).toHaveLength(1);
  });
});
