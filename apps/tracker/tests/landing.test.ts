// The Deeparzak landing (app/page.tsx with its two client islands) has no
// browser in this suite — Next compiles the page's TSX itself (tsconfig
// keeps `jsx: preserve`), so a test cannot render it either. These checks
// read its source instead, for what a broken landing would otherwise get
// wrong silently: a class the stylesheet does not declare, a colour token
// nobody defines, an image that is not in public/, a download link that is
// not the manifest's. What the page does in a browser (hover, tap, the
// section mark, lazy images) is checked by hand against the dev server.

import { existsSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import manifest from "../public/latest.json";

const appRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (relative: string) => readFileSync(join(appRoot, relative), "utf8");
const PAGE_FILES = ["app/page.tsx", "app/section-nav.tsx", "app/live-counts.tsx"];

describe("Deeparzak landing", () => {
  it("every class the page uses is declared in its stylesheet", () => {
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

  it("has one h1, three download links, an alt on every image, and only images that exist", () => {
    const page = read("app/page.tsx");

    expect(page.match(/<h1\b/g)).toHaveLength(1);

    // Every anchor that reads the manifest takes its url — three of them.
    const fromManifest = [...page.matchAll(/href=\{([^}]*)\}/g)]
      .map((m) => m[1])
      .filter((expr) => expr.includes("manifest"));
    expect(fromManifest).toEqual(["manifest.url", "manifest.url", "manifest.url"]);

    // Eight: the mark in the header, the window on the ink, the three crops
    // of one task, the Commander, the dark shot, and the mark at the end.
    const images = page.match(/<img\b[\s\S]*?\/>/g) ?? [];
    expect(images.length).toBe(8);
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

  it("shares with a picture: a 1200 × 630 PNG that exists, declared for Open Graph and for X", () => {
    const page = read("app/page.tsx");
    // One address, read by both cards, with its size.
    expect(page.includes('const SHARE_IMAGE = "/og-image.png";')).toBe(true);
    expect(page.includes("const shareImage = { url: SHARE_IMAGE, width: 1200, height: 630 };")).toBe(true);
    expect(page.includes("images: [{ ...shareImage, type: \"image/png\" }]")).toBe(true);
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
});
