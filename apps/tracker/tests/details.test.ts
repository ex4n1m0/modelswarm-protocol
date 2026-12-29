// The technical details page (app/details/page.tsx, ADR-054): everything
// the landing carried before it went minimal — read off its source, as the
// landing's own tests read theirs, because Next compiles the TSX itself and
// no test here renders it. The copy contract lives on this page now: honest
// tense, no engine or model-format names, no overclaims — each sentence
// pinned below is one a broken page would otherwise get wrong silently.

import { existsSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const appRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (relative: string) => readFileSync(join(appRoot, relative), "utf8");
// The page's words, as a visitor can meet them: its comments out (a line
// comment, a JSX comment), and the whitespace folded — a sentence in the JSX
// runs across lines.
const pageWords = () =>
  read("app/details/page.tsx")
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, " ")
    .replace(/^\s*\/\/.*$/gm, " ")
    .replace(/\s+/g, " ");

describe("Deeparzak technical details — the facts the landing moved here", () => {
  it("carries every section the header's links name, in the page's own order", () => {
    const page = read("app/details/page.tsx");
    const how = page.indexOf('id="how"');
    const setup = page.indexOf('id="setup"');
    const commander = page.indexOf('id="commander"');
    const holds = page.indexOf('id="holds"');
    const account = page.indexOf('id="account"');
    expect(how).toBeGreaterThan(-1);
    expect(setup).toBeGreaterThan(how);
    expect(commander).toBeGreaterThan(setup);
    expect(holds).toBeGreaterThan(commander);
    expect(account).toBeGreaterThan(holds);
    // The header keeps the section links and the way back to the landing.
    expect(page).toContain("<SectionNav />");
    expect(page).toContain('href="/"');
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

  it("tells of the browser client since 0.22.0: two ways in, and the chat sealed with the browser named", () => {
    const page = pageWords();
    // The way in is this site's own page, by a relative link — said in the
    // benefits and again at the account section's end.
    expect(page.match(/href="\/remote"/g)).toHaveLength(2);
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
    // in on the site — where the benefits say it, and in the technical
    // table; never as between machines alone again.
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

  it("says the account in its own section: three benefits, the sign-up policy, the live counts", () => {
    const page = read("app/details/page.tsx");
    const account = page.indexOf('id="account"');
    // Three benefits, no more: one sign-in, any browser, private.
    const labels = [...page.matchAll(/"((?:One sign-in|Any browser|Private)\.)",/g)].map((m) => m[1]);
    expect(labels).toEqual(["One sign-in.", "Any browser.", "Private."]);
    // The policy line and the counters follow the benefits, in the same
    // section — the landing's own islands, moved here with the facts.
    expect(page.indexOf("<SignupSeats />")).toBeGreaterThan(account);
    expect(page.indexOf("<LiveCounts />")).toBeGreaterThan(page.indexOf("<SignupSeats />"));
    // The owner's sentence about the product is kept word for word, up to
    // its dash.
    const words = pageWords();
    expect(words).toContain(
      "Deeparzak puts an agent on every computer you own. Tell it what needs doing and the agent on that machine takes over its keyboard, mouse and apps, does the work, and reports back.",
    );
  });

  it("keeps the copy contract: hash not word, sealed not encrypted, no false open source, the true delete", () => {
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
    // The Commander's delete in true words: a drive whose Recycle Bin is off
    // gets a delete for good, and the question says so (the owner's ruling
    // of 2026-12-22, the app's ADR-025) — said where the Commander is and
    // in the table.
    expect(words.match(/for good: the question says which/g)).toHaveLength(2);
    expect(words).not.toContain("It goes to the Recycle Bin, and never overwrites");
  });

  it("shows the real window and its evidence: seven images, every one named and real", () => {
    const page = read("app/details/page.tsx");
    // The mark in the header, the window, the three crops of one task, the
    // Commander, and the mark at the end.
    const images = page.match(/<img\b[\s\S]*?\/>/g) ?? [];
    expect(images.length).toBe(7);
    for (const tag of images) {
      expect(tag).toMatch(/\salt="/);
      const src = / src="(\/[^"]*)"/.exec(tag)?.[1];
      expect(src).toBeTruthy();
      expect(existsSync(join(appRoot, "public", src ?? ""))).toBe(true);
    }
    // The window is honestly labelled: sample data, on the version the
    // shots were rendered from.
    expect(page).toContain("Names and messages in it are sample data.");
  });

  it("the landing's sign-in box is gone: no page imports one, and the file is deleted", () => {
    expect(existsSync(join(appRoot, "app/sign-in.tsx"))).toBe(false);
    expect(read("app/page.tsx")).not.toContain('from "./sign-in"');
    expect(read("app/details/page.tsx")).not.toContain('from "./sign-in"');
    expect(read("app/page.tsx")).not.toContain("<SignIn");
    // The hand itself (lib/browser/handoff.ts) is still the way /account
    // and /remote's own form hand a password over.
    expect(existsSync(join(appRoot, "lib/browser/handoff.ts"))).toBe(true);
  });
});
