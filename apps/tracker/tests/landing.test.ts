// The Deeparzak landing (app/page.tsx, minimal since ADR-054) has no
// browser in this suite — Next compiles the page's TSX itself (tsconfig
// keeps `jsx: preserve`), so a test cannot render it either. These checks
// read its source instead, for what a broken landing would otherwise get
// wrong silently: a class the stylesheet does not declare, a colour token
// nobody defines, an image that is not in public/, a download link that is
// not the manifest's, and — the owner's word of 2026-12-30 — a landing
// that says ONLY the four lines and the three buttons: every fact lives on
// a sub-page (tests/details.test.ts pins them there).

import { existsSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import manifest from "../public/latest.json";

const appRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (relative: string) => readFileSync(join(appRoot, relative), "utf8");
const PAGE_FILES = ["app/page.tsx", "app/details/page.tsx", "app/section-nav.tsx", "app/live-counts.tsx", "app/signup-seats.tsx"];
// The page's words, as a visitor can meet them: its comments out (a line
// comment, a JSX comment), and the whitespace folded — a sentence in the JSX
// runs across lines.
const pageWords = () =>
  read("app/page.tsx")
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, " ")
    .replace(/^\s*\/\/.*$/gm, " ")
    .replace(/\s+/g, " ");

describe("Deeparzak landing — one column, four lines, three buttons", () => {
  it("every class the pages use is declared in the stylesheet", () => {
    const css = read("app/landing.module.css").replace(/\/\*[\s\S]*?\*\//g, "");
    const declared = new Set([...css.matchAll(/\.([A-Za-z_][A-Za-z0-9_-]*)/g)].map((m) => m[1]));
    const used = new Set(
      PAGE_FILES.flatMap((file) => [...read(file).matchAll(/styles\.([A-Za-z0-9_]+)/g)].map((m) => m[1])),
    );
    expect(used.size).toBeGreaterThan(30);
    expect([...used].filter((name) => !declared.has(name))).toEqual([]);
  });

  it("every token the stylesheet reads is defined somewhere", () => {
    const defined = new Set(
      [...`${read("app/globals.css")}\n${read("app/landing.module.css")}`.matchAll(/(--[a-z0-9-]+)\s*:/gi)].map(
        (m) => m[1],
      ),
    );
    const used = new Set(
      [...read("app/landing.module.css").matchAll(/var\((--[a-z0-9-]+)/gi)].map((m) => m[1]),
    );
    expect(used.size).toBeGreaterThan(8);
    expect([...used].filter((token) => !defined.has(token))).toEqual([]);
  });

  it("has one h1, one download link that reads the manifest, and one image that exists", () => {
    const page = read("app/page.tsx");

    expect(page.match(/<h1\b/g)).toHaveLength(1);

    // The one action that downloads reads the manifest's url — the same
    // file the app's updater reads, so the button cannot drift from what is
    // published.
    const fromManifest = [...page.matchAll(/href=\{([^}]*)\}/g)]
      .map((m) => m[1])
      .filter((expr) => expr.includes("manifest"));
    expect(fromManifest).toEqual(["manifest.url"]);

    // One picture: the mark, above the name. Every image says what it is,
    // and its files exist.
    const images = page.match(/<img\b[\s\S]*?\/>/g) ?? [];
    expect(images.length).toBe(1);
    for (const tag of images) {
      expect(tag).toMatch(/\salt="/);
      const src = / src="(\/[^"]*)"/.exec(tag)?.[1];
      expect(src).toBeTruthy();
      expect(existsSync(join(appRoot, "public", src ?? ""))).toBe(true);
    }

    // The page never says the manifest's internal product code.
    expect(page).not.toContain("manifest.product");
    expect(page).not.toContain(manifest.product);
  });

  it("says the owner's four lines, in their order, and nothing of the facts that moved to sub-pages", () => {
    const page = read("app/page.tsx");
    const name = page.indexOf(">Deeparzak<");
    const what = page.indexOf(">Remote Control<");
    const span = page.indexOf(">One to Many<");
    const how = page.indexOf(">by AI Agent<");
    expect(name).toBeGreaterThan(-1);
    expect(what).toBeGreaterThan(name);
    expect(span).toBeGreaterThan(what);
    expect(how).toBeGreaterThan(span);
    // The buttons follow, in the owner's order — pinned by their targets,
    // which are each unique to the page.
    const details = page.indexOf('href="/details"');
    const download = page.indexOf("href={manifest.url}");
    const signin = page.indexOf('href="/remote"');
    expect(details).toBeGreaterThan(how);
    expect(download).toBeGreaterThan(details);
    expect(signin).toBeGreaterThan(download);
    for (const label of ["Technical Details", "Download for Windows", "Online Sign-In"]) {
      expect(page).toContain(label);
    }

    // The landing carries no facts: every section and every claim lives on
    // a sub-page (ADR-054). What it may not say is pinned as it is for the
    // details page — the landing says none of it.
    for (const gone of [
      "What to know.",
      "The Commander.",
      "Three steps.",
      "Ask here.",
      "sealed",
      "hash of your password",
      "64-bit",
      "sign-up is by invitation",
      "source on GitHub",
      "Recycle Bin",
    ]) {
      expect(page.includes(gone), gone).toBe(false);
    }
    // No client island, no fetch: the landing runs no script and sends no
    // request (the handoff test pins it the same way).
    for (const island of ["live-counts", "signup-seats", "sign-in", "section-nav"]) {
      expect(page.includes(`from "./${island}"`), island).toBe(false);
    }
    expect(page).not.toMatch(/\bfetch\s*\(/);
  });

  it("points the three buttons where they belong: /details, the manifest, /remote", () => {
    const page = read("app/page.tsx");
    expect(page).toContain('href="/details"');
    expect(page.match(/href="\/remote"/g)).toHaveLength(1);
    expect(page).toContain('href={manifest.url}');
  });

  it("shares with a picture: a 1200 × 630 PNG that exists, declared for Open Graph and for X", () => {
    const page = read("app/page.tsx");
    // One address, read by both cards, with its size.
    expect(page.includes('const SHARE_IMAGE = "/og-image.png";')).toBe(true);
    expect(page.includes("const shareImage = { url: SHARE_IMAGE, width: 1200, height: 630 };")).toBe(true);
    expect(page.includes('images: [{ ...shareImage, type: "image/png" }]')).toBe(true);
    expect(page.includes('card: "summary_large_image"')).toBe(true);
    expect(page.includes("images: [shareImage]")).toBe(true);
    // A page's openGraph replaces the layout's (Next 15): the address, the
    // name and the sentence are said again, from the one module both read.
    for (const said of ["url: SITE_URL", "siteName: SITE_NAME", "title: TITLE", "description: DESCRIPTION"]) {
      expect(page.includes(said)).toBe(true);
    }
    expect(page.includes('from "./site"')).toBe(true);
    expect(read("app/layout.tsx").includes('from "./site"')).toBe(true);

    // The file is a PNG of exactly that size, light enough for any feed.
    const file = join(appRoot, "public/og-image.png");
    expect(existsSync(file)).toBe(true);
    const png = readFileSync(file);
    expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    expect(png.toString("ascii", 12, 16)).toBe("IHDR");
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([1200, 630]);
    expect(png.length).toBeLessThan(400_000);
  });

  it("the landing keeps the product's own name, written as the app writes it", () => {
    const page = pageWords();
    expect(page).toContain("Deeparzak");
    expect(page).not.toMatch(/DeepArzak/);
  });
});
