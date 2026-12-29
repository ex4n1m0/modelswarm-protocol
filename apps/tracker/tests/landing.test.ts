// The Deeparzak landing (app/page.tsx with its three client islands) has no
// browser in this suite — Next compiles the page's TSX itself (tsconfig
// keeps `jsx: preserve`), so a test cannot render it either. These checks
// read its source instead, for what a broken landing would otherwise get
// wrong silently: a class the stylesheet does not declare, a colour token
// nobody defines, an image that is not in public/, a download link that is
// not the manifest's. What the page does in a browser (hover, tap, the
// section mark, lazy images, the first screen's two columns) is looked at
// on the built page before every release (ADR-052).

import { existsSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import manifest from "../public/latest.json";

const appRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (relative: string) => readFileSync(join(appRoot, relative), "utf8");
const PAGE_FILES = ["app/page.tsx", "app/section-nav.tsx", "app/live-counts.tsx", "app/sign-in.tsx"];
// The page's words, as a visitor can meet them: its comments out (a line
// comment, a JSX comment), and the whitespace folded — a sentence in the JSX
// runs across lines.
const pageWords = () =>
  read("app/page.tsx")
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, " ")
    .replace(/^\s*\/\/.*$/gm, " ")
    .replace(/\s+/g, " ");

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

    // Every anchor that reads the manifest takes its url — three of them
    // (the header, the first screen, the end of the page).
    const fromManifest = [...page.matchAll(/href=\{([^}]*)\}/g)]
      .map((m) => m[1])
      .filter((expr) => expr.includes("manifest"));
    expect(fromManifest).toEqual(["manifest.url", "manifest.url", "manifest.url"]);

    // Seven: the mark in the header, the window, the three crops of one
    // task, the Commander, and the mark at the end.
    const images = page.match(/<img\b[\s\S]*?\/>/g) ?? [];
    expect(images.length).toBe(7);
    for (const tag of images) {
      expect(tag).toMatch(/\salt="/);
      const src = / src="(\/[^"]*)"/.exec(tag)?.[1];
      expect(src).toBeTruthy();
      expect(existsSync(join(appRoot, "public", src ?? ""))).toBe(true);
    }

    // A picture's denser copies (srcSet) exist, and each has the proportions
    // of the copy the page names in src — so a picture keeps one shape at
    // every density. A copy that is its own file is N times it; a box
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

  it("says what the app does since 0.21.0: no per-machine switch, and Sign out in the Config menu", () => {
    const page = pageWords();
    // The copy that described the switch every machine used to have. (The
    // Commander's own Settings switch is another thing, and stays.)
    for (const gone of ["while its switch is on", "switch is on", "an on/off switch", "each with an on switch"]) {
      expect(page.includes(gone), gone).toBe(false);
    }
    // The Config menu's own sentence names Sign out, which it holds since
    // the same release (a row of the table since 2026-12-28).
    const configMenu = /The Config menu holds[^.]*\./.exec(page)?.[0] ?? "";
    expect(configMenu).toContain("Sign out");
  });

  it("tells of the browser client since 0.22.0: one way in, and the chat sealed with the browser named", () => {
    const page = pageWords();
    // The way in, once: the page this site serves, by a relative link —
    // never a download link, so the three that read the manifest stay three.
    expect(page.match(/href="\/remote"/g)).toHaveLength(1);
    for (const said of [
      "Your machines, chats and Arzak at <a href=\"/remote\">remote.deepflux.space/remote</a> — nothing to install.",
      "The browser client runs in a current browser, with no Commander; its messages travel by the server’s mailbox — sealed, but never straight to a machine.",
      "need a computer of your account online: a computer opens the room, and each agent answers from its own machine.",
      // The browser's own sign-in, in true words (a copy review,
      // 2026-12-27): its real length, and that closing the tab does not
      // end it.
      "shows the site its name in the chat and when its tab was last seen. Its sign-in lasts until Sign out is pressed there, or for 14 days; closing the tab does not end it.",
    ]) {
      expect(page.includes(said), said).toBe(true);
    }
    // The people's chat is sealed between the machines AND a browser signed
    // in on the site — where the account panel says it, and in the
    // technical table; never as between machines alone again.
    expect(page.match(/a browser signed in on the site/g)).toHaveLength(2);
    for (const alone of [
      "end-to-end encrypted between its machines",
      "end-to-end encrypted between the machines of the account.",
      "sealed between your machines —",
    ]) {
      expect(page.includes(alone), alone).toBe(false);
    }
    // What the site may say about privacy (ADR-052): the site "relays
    // without reading" — it is the site's code that reads nothing, not a
    // property of the protocol, and "cannot read" was an overclaim found
    // twice on this page. And "encrypted" is not the page's word: "sealed".
    expect(page).not.toMatch(/cannot read/i);
    expect(page).not.toContain("end-to-end encrypted");
    // The browser's room has no Stop: the sentence scopes itself to the app.
    expect(page).not.toContain("The Stop button works from every chat window.");
    expect(page.match(/The Stop button works from every chat window in the app\./g)?.length).toBe(2);
  });

  it("has the sign-in box since 2026-12-27 (the owner's order): in the account panel, on the first screen", () => {
    const page = read("app/page.tsx");
    // The page's third client island, in the account panel of the first
    // screen — under what the account gives, and above every other section.
    expect(page).toContain('import SignIn from "./sign-in";');
    const panel = page.indexOf("className={styles.account}");
    const benefits = page.indexOf("className={styles.benefits}");
    const box = page.indexOf("<SignIn />");
    expect(panel).toBeGreaterThan(-1);
    expect(benefits).toBeGreaterThan(panel);
    expect(box).toBeGreaterThan(benefits);
    expect(box).toBeLessThan(page.indexOf("</section>", panel));
    expect(panel).toBeLessThan(page.indexOf('id="how"'));
    // The box stands before the window in the document too (the guard the
    // test always had: the account comes before the product shots).
    expect(box).toBeLessThan(page.indexOf('id="window"'));
    // Still one LINK to /remote: the box moves the page itself, it is no
    // anchor (what it does with the fields is tests/browser-handoff.test.ts).
    expect(page.match(/href="\/remote"/g)).toHaveLength(1);
  });

  it("has the world population counter since 2026-12-30 (the owner's order): under the technical details", () => {
    const page = read("app/page.tsx");
    // The page's fourth client island, under the technical details table —
    // inside its section, below every word of it.
    expect(page).toContain('import { WorldPopulation } from "./world-population";');
    const details = page.indexOf("<details className={styles.details}>");
    const counter = page.indexOf("<WorldPopulation />");
    expect(details).toBeGreaterThan(-1);
    expect(counter).toBeGreaterThan(details);
    expect(counter).toBeLessThan(page.indexOf("</section>", details));
    // The counter is a client island, not an inline script: the page has
    // none (its CSP carries 'unsafe-inline' for Next's hydration only).
    expect(page).not.toMatch(/<script[^>]*>\s*const URL/);
  });

  it("says the account is required first, and what it gives (the owner's word of 2026-12-28)", () => {
    const page = read("app/page.tsx");
    // In the first screen, before any other section: that an account is
    // required, then what it is.
    const first = page.indexOf("className={styles.first}");
    const eyebrow = page.indexOf(">Account required<");
    const title = page.indexOf("One account. Every computer you own.");
    expect(eyebrow).toBeGreaterThan(first);
    expect(title).toBeGreaterThan(eyebrow);
    expect(title).toBeLessThan(page.indexOf('id="how"'));
    // Three benefits, no more: one sign-in, any browser, private.
    const labels = [...page.matchAll(/"((?:One sign-in|Any browser|Private)\.)",/g)].map((m) => m[1]);
    expect(labels).toEqual(["One sign-in.", "Any browser.", "Private."]);
    expect(page).toContain("const BENEFITS: Array<[string, ReactNode]> = [");
    // What it says about privacy keeps to what the site's code does: a
    // hash of the password is kept, and the machines' chat, tasks and files
    // are relayed unread — the people's chat by its own name. The browser
    // client is party to the chat and the tasks (it derives the account
    // key), never to the Commander's files: a fact check, 2026-12-28.
    const words = pageWords();
    expect(words).toContain(
      "The site keeps only a hash of your password. Your Only Humans Chat and tasks are sealed between your machines and a browser signed in on the site, files between your machines — the site relays all three without reading.",
    );
    // The page does not call the app open source: its repository is public
    // and carries no licence (a fact check, 2026-12-28).
    expect(words).not.toMatch(/open source/i);
    // The platform limit stays said (it was pinned by the test before this
    // change; the code review of 2026-12-28 noticed it had been dropped).
    expect(words).toContain("64-bit only, and the installer is not code-signed yet");
    expect(words).toContain("The browser client runs in a current browser, with no Commander");
    // The Commander's delete in true words: a drive whose Recycle Bin is off
    // gets a delete for good, and the question says so (the owner's ruling
    // of 2026-12-22, the app's ADR-025) — said where the Commander is and
    // in the table.
    expect(words.match(/for good: the question says which/g)).toHaveLength(2);
    expect(words).not.toContain("It goes to the Recycle Bin, and never overwrites");
    // The owner's sentence, word for word up to its dash.
    expect(words).toContain(
      "Deeparzak puts an agent on every computer you own. Tell it what needs doing and the agent on that machine takes over its keyboard, mouse and apps, does the work, and reports back.",
    );
  });
});
