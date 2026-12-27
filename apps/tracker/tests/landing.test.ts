// The Deeparzak landing (app/page.tsx with its three client islands) has no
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
const PAGE_FILES = ["app/page.tsx", "app/section-nav.tsx", "app/live-counts.tsx", "app/sign-in.tsx"];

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

    // A picture's denser copies (srcSet) exist, and each has the proportions
    // of the copy the page names in src — so a picture keeps one shape at
    // every density; the closing line is set in the drawing's sky and moves
    // with its height. A copy that is its own file is N times it; a box
    // written in the markup has the same proportions too. (The three crops
    // are one file, named twice: the 2x of their own box.)
    const size = (file: string): [number, number] => {
      const png = readFileSync(join(appRoot, "public", file));
      return [png.readUInt32BE(16), png.readUInt32BE(20)];
    };
    for (const tag of images) {
      const srcFile = / src="\/([^"]*)"/.exec(tag)?.[1] ?? "";
      const base = size(srcFile);
      const copies = (/ srcSet="([^"]*)"/.exec(tag)?.[1] ?? "").split(", ").filter(Boolean);
      for (const copy of copies) {
        const [file, descriptor] = copy.split(" ");
        const [w, h] = size(file);
        expect(w * base[1]).toBe(h * base[0]);
        if (descriptor.endsWith("x") && file.slice(1) !== srcFile) expect([w, h]).toEqual(base.map((n) => n * Number(descriptor.slice(0, -1))));
        if (descriptor.endsWith("w")) expect(w).toBe(Number(descriptor.slice(0, -1)));
      }
      const box = [/ width=\{(\d+)\}/.exec(tag)?.[1], / height=\{(\d+)\}/.exec(tag)?.[1]].map(Number);
      if (box[0] && box[1]) expect(box[0] * base[1]).toBe(box[1] * base[0]);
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

  it("says what the app does since 0.21.0: no per-machine switch, and Sign out in the Config menu", () => {
    // Whitespace is folded first: a sentence in the JSX runs across lines.
    const page = read("app/page.tsx").replace(/\s+/g, " ");
    // The copy that described the switch every machine used to have. (The
    // Commander's own Settings switch is another thing, and stays.)
    for (const gone of ["while its switch is on", "switch is on", "an on/off switch", "each with an on switch"]) {
      expect(page.includes(gone), gone).toBe(false);
    }
    // The Config menu's own sentence names Sign out, which it holds since
    // the same release.
    const configMenu = /The Config menu holds[^.]*\./.exec(page)?.[0] ?? "";
    expect(configMenu).toContain("Sign out");
  });

  it("tells of the browser client since 0.22.0: one way in, and the chat not scoped to machines alone", () => {
    const page = read("app/page.tsx").replace(/\s+/g, " ");
    // The way in, once: the page this site serves, by a relative link —
    // never a download link, so the three that read the manifest stay three.
    expect(page.match(/href="\/remote"/g)).toHaveLength(1);
    for (const said of [
      "From any browser, too.",
      'Sign in at <a href="/remote">remote.deepflux.space/remote</a>{" "} for the list of your machines,',
      "nothing to install.",
      "The Commander is in the app only.",
    ]) {
      expect(page.includes(said), said).toBe(true);
    }
    // The people's chat is sealed between machines AND a browser signed in
    // on the site — said three times: where the first shot is explained, in
    // the technical table, and under "Straight answers"; never as between
    // machines alone again.
    expect(page.match(/a browser signed in on the site/g)).toHaveLength(3);
    expect(page).not.toContain("end-to-end encrypted between its machines. Agents stay out.");
    expect(page).not.toContain("end-to-end encrypted between the machines.");
    // The site is four things now; and its limits name the browser's own —
    // in true words (a copy review, 2026-12-27): the sign-in's real length,
    // that a computer must be on, and that Windows is the app's limit.
    expect(page.includes("The site is four things — the account server, the model&apos;s door, the download, and the browser client.")).toBe(true);
    expect(page).not.toContain("The site is three things");
    for (const said of [
      "The browser client has no Commander, and its messages travel by the server&apos;s mailbox — sealed, but never straight to a machine. And the chats need a computer of the account online: a computer opens the room, and each agent answers from its own machine.",
      "while a browser is signed in to the site, that browser&apos;s name in the chat and when its tab was last seen. A browser&apos;s sign-in lasts until Sign out is pressed there, or for 14 days; closing the tab does not end it.",
      "The app is 64-bit Windows only. The browser client runs in a current browser, with nothing installed.",
    ]) {
      expect(page.includes(said), said).toBe(true);
    }
    // The browser's room has no Stop: the sentence scopes itself to the app.
    expect(page).not.toContain("The Stop button works from every chat window.");
    expect(page.match(/The Stop button works from every chat window in the app\./g)?.length).toBe(2);
  });

  it("has the sign-in box since 2026-12-27 (the owner's order): inside the account's note, on the first screen", () => {
    const page = read("app/page.tsx");
    // The page's third client island, in the lane that says why there is an
    // account — and above the window, so it is on the first screen.
    expect(page).toContain('import SignIn from "./sign-in";');
    const note = page.indexOf("className={styles.accountBody}");
    const box = page.indexOf("<SignIn />");
    expect(note).toBeGreaterThan(-1);
    expect(box).toBeGreaterThan(note);
    expect(box).toBeLessThan(page.indexOf("</div>", note));
    expect(box).toBeLessThan(page.indexOf('id="window"'));
    // Still one LINK to /remote: the box moves the page itself, it is no
    // anchor (what it does with the fields is tests/browser-handoff.test.ts).
    expect(page.match(/href="\/remote"/g)).toHaveLength(1);
  });
});
