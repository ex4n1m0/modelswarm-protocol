// H2 + repo hygiene: no inference runtime references, no background timers,
// protocol version parity across the three copies.

import { describe, expect, it } from "vitest";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, dirname, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { MSP_PROTOCOL_VERSION } from "@/lib/version";
import { DEFAULT_RATE_LIMITS } from "@/lib/ratelimit";
import { LEASE_TTL_MS, TOKEN_GRACE_MS } from "@/lib/constants";

const here = dirname(fileURLToPath(import.meta.url));
const appRoot = join(here, "..");

function listFiles(dir: string, exts: string[]): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === ".next" || entry === ".git") continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...listFiles(full, exts));
    else if (exts.some((e) => entry.endsWith(e))) out.push(full);
  }
  return out;
}

const sourceFiles = [
  ...listFiles(join(appRoot, "lib"), [".ts"]),
  ...listFiles(join(appRoot, "app"), [".ts", ".tsx"]),
  ...listFiles(join(appRoot, "scripts"), [".mjs"]),
  ...listFiles(join(appRoot, "migrations"), [".sql"]),
];

describe("H2 no inference runtime in the tracker source", () => {
  it("no file under lib/app/scripts/migrations references the runtime or model files", () => {
    expect(sourceFiles.length).toBeGreaterThan(20);
    const offenders = sourceFiles.filter((file) => {
      const src = readFileSync(file, "utf8");
      return /llama|gguf/i.test(src);
    });
    expect(offenders).toEqual([]);
  });

  it("no *.gguf artifacts anywhere under apps/tracker", () => {
    const artifacts = listFiles(appRoot, [".gguf", ".bin"]);
    expect(artifacts).toEqual([]);
  });

  it("no dependency name references the runtime", () => {
    const pkg = JSON.parse(readFileSync(join(appRoot, "package.json"), "utf8")) as {
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    const names = [...Object.keys(pkg.dependencies), ...Object.keys(pkg.devDependencies)];
    expect(names.filter((n) => /llama|gguf/i.test(n))).toEqual([]);
  });
});

describe("D3 companion: no background timers/crons in tracker source", () => {
  // D3 targets the tracker SERVICE (no server-side background work). The
  // landing's other client islands use none either (a scroll listener and
  // fetches). Two files are allowed a timer since the browser client and the
  // population counter — the client's page, which collects its mailbox on a
  // timed loop, as a tab must; and the landing's world population island,
  // which moves a number ten times a second, as a counter must. Both are
  // browser code, their timers armed in an effect. The allowance is each
  // file's NAME and nothing wider: not a directive (a "use client" module
  // still runs on the server while it renders), not a folder.
  const TIMER_ALLOWED = ["app/remote/page.tsx", "app/world-population.tsx"];
  const hasTimer = (src: string): boolean => /\b(setTimeout|setInterval|setImmediate)\b/.test(src);
  const code = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"];
  const scanned = (): string[] => [
    ...listFiles(join(appRoot, "lib"), code),
    ...listFiles(join(appRoot, "app"), code),
    ...["middleware.ts", "middleware.js", "middleware.mjs", "middleware.cjs", "instrumentation.ts", "instrumentation.js"]
      .map((name) => join(appRoot, name))
      .filter((file) => existsSync(file)),
  ];

  it("no setTimeout/setInterval/setImmediate anywhere in lib/app, but in the files named", () => {
    const offenders = scanned().filter((file) => {
      if (TIMER_ALLOWED.includes(relative(appRoot, file).split(sep).join("/"))) return false;
      return hasTimer(readFileSync(file, "utf8"));
    });
    expect(offenders).toEqual([]);
  });

  it("the files allowed a timer exist, open as browser code, and are scanned", () => {
    const files = scanned().map((file) => relative(appRoot, file).split(sep).join("/"));
    for (const allowed of TIMER_ALLOWED) {
      expect(files).toContain(allowed);
      const src = readFileSync(join(appRoot, allowed), "utf8");
      expect(/^\s*(?:\/\/[^\n]*\n|\/\*[\s\S]*?\*\/\s*)*["']use client["']/.test(src)).toBe(true);
    }
  });
});

describe("protocol version parity", () => {
  it("lib/version.ts matches protocol/msp-v1.md", () => {
    const doc = readFileSync(join(here, "..", "..", "..", "protocol", "msp-v1.md"), "utf8");
    const match = /Protocol version constant:\s*`"([^"]+)"/.exec(doc);
    expect(match).not.toBeNull();
    expect(MSP_PROTOCOL_VERSION).toBe(match![1]);
    expect(MSP_PROTOCOL_VERSION).toBe("1");
  });

  it("frozen constants stay inside their bands", () => {
    expect(LEASE_TTL_MS).toBeGreaterThanOrEqual(60_000);
    expect(LEASE_TTL_MS).toBeLessThanOrEqual(90_000);
    expect(TOKEN_GRACE_MS).toBe(60_000);
    expect(DEFAULT_RATE_LIMITS.peerPerInstallation).toBe(60);
    expect(DEFAULT_RATE_LIMITS.unsignedPerIp).toBe(60);
    expect(DEFAULT_RATE_LIMITS.enrollPerIp).toBe(10);
    expect(DEFAULT_RATE_LIMITS.publicPerIp).toBe(120);
  });
});
