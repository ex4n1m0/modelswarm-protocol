// Deeparzak landing (ADR-020, 2026-12-19). The ModelSwarm landing that
// lived at this root is superseded — the MSP product's own surfaces stay
// at their URLs (/reference, /api/*), and its census and download sections
// went with it. Copy contract (the standing rules, kept): honest tense,
// no engine or model-format names, no payments or credits, no fake
// status; the download's version, size and file are read from
// public/latest.json — the same manifest the app's updater reads — so the
// page cannot drift from what is published. One owner-ordered exception:
// the live download and account counters, real counts from /api/v1/stats.
// The page wears its colors — the `.dz` scope in globals.css — from the
// owner's first mark (2026-12-19): one small rider holding the lines of a
// whole fleet of great beasts.
// The mark (public/mark.png at 1x, mark-2x, mark-3x; mark-small and its 2x,
// 3x are the rider for the header) is the owner's own second drawing of it,
// given 2026-12-22:
// a rider in a straw hat on a great beast, the flock on the lines above.
// The first was 1200 pixels wide and pixelated at the page's end. The
// drawing arrived as a 1536 × 864 picture with a cream paper of its own, a
// vignette and stains; it was rebuilt flat — the same lines, each pixel
// resolved as the paper or one of the drawing's own colours — on the page's
// exact paper (#EAE2D4), at 1x, 2x and 3x. So the plate needs no box, no
// blend and no crop: its paper is the page's.
//
// Redesign, 2026-12-22, on the owner's word that the page still did not
// please ("go online and do a research for a proper website design"). What
// the research said, in three lines: the first screen must name what the
// product is (Nielsen Norman Group: the tagline has to say what the company
// does, and a visitor reads about a fifth of the text); the strong product
// sites SHOW the product in the first screen and keep their sections to a
// picture and a few short points; and every one of them has a typeface of
// its own. So: the title says what this is — "Remote Control" over
// "by AI agent", the owner's own simplification, the day the page went
// live, of their words for the concept ("AI Agent remote computer
// control"); the real window — version 0.17.1, with the Commander —
// stands in the first screen; the story of one task is told in three
// crops of the real window; the technical table waits one press away;
// and the headings wear Young Serif.
// The owner's own sentence about the product is kept word for word.
//
// Release 0.21.0 (2026-12-27): the per-machine switch is gone from the app.
// Each computer shows online or offline, and every computer of the account
// takes tasks from the owner's other computers — the owner's ruling of
// 2026-12-22: all the computers of an account are one owner's. The copy
// that described the switch says so now. The shots in public/ui are still
// the 0.17.1 window, switches and all, until they are captured again.
// The same release puts Sign out in the Config menu, and the stop key is
// told as it works: on the computer's own keyboard only, with the Stop
// button in every chat window.
//
// Release 0.22.0 (2026-12-27): the browser client. A person signs in on
// this site (/remote) and takes part from any browser — the list of the
// machines, the Only Humans Chat, a private chat with a machine's Arzak —
// with nothing installed; the computers admit a registered browser since
// the same release. The page says so once, under its three steps, and the
// three sentences that scoped the people's chat to machines name the
// browser too. The site is four things now, not three. A copy review the
// same day (2026-12-27) had three things said as they are: the website's
// sign-in outlives a closed tab (it lasts until Sign out, or 14 days), the
// chats need a computer of the account online, and "64-bit Windows only"
// is the app's limit, not the browser client's.
//
// The shots in public/ui are the real 0.17.1 window: its own built bundle
// (apps/desktop/dist) rendered with sample data behind its bridge, at
// 2000 × 1333, once at 1x and once at 2x — no pixel of them is drawn by
// hand. The names, messages, folders and sizes in them are sample data,
// and the page says so under the first shot.
//
// The sign-in box (the owner's order of 2026-12-27: the login on the
// landing page), under the account's note: the page's third client island
// (app/sign-in.tsx). It collects the user name and the password and hands
// them to the browser client through the document's memory
// (lib/browser/handoff.ts) — the landing itself sends no request of its own
// and keeps nothing; /remote signs in, as from its own form. Because of
// the box, the landing carries the browser client's policy too
// (next.config.mjs).

import { Fragment, type ReactNode } from "react";
import type { Metadata, Viewport } from "next";
import localFont from "next/font/local";
import manifest from "../public/latest.json";
import { DESCRIPTION, SITE_NAME, SITE_URL, TITLE } from "./site";
import { LiveCounts } from "./live-counts";
import { SectionNav } from "./section-nav";
import SignIn from "./sign-in";
import styles from "./landing.module.css";

// The headings' face: one Latin subset (27 KB), self-hosted under the SIL
// Open Font License (app/fonts/OFL-YoungSerif.txt). It names itself in
// --font-display-src; globals.css resolves that into the headings' stack.
const display = localFont({
  src: "./fonts/YoungSerif-Regular.woff2",
  weight: "400",
  display: "swap",
  variable: "--font-display-src",
  adjustFontFallback: "Times New Roman",
});

// A phone's browser bar takes the paper too.
export const viewport: Viewport = { themeColor: "#EAE2D4" };

// The picture a link to this page shows beside itself — the landing's last
// screen, the drawing with the brand and the title in its sky, as a
// 1200 × 630 card (typeset in scripts/og-image/og-image.html, rendered to
// public/og-image.png). A page's `openGraph` replaces the root layout's
// in Next 15 rather than merging into it, so the address, the name and the
// sentence are said again — from the one module the layout reads too.
const SHARE_IMAGE = "/og-image.png";
const shareImage = { url: SHARE_IMAGE, width: 1200, height: 630 };
export const metadata: Metadata = {
  openGraph: {
    type: "website",
    url: SITE_URL,
    siteName: SITE_NAME,
    title: TITLE,
    description: DESCRIPTION,
    images: [{ ...shareImage, type: "image/png" }],
  },
  twitter: {
    card: "summary_large_image",
    title: TITLE,
    description: DESCRIPTION,
    images: [shareImage],
  },
};

const SOURCE = "https://github.com/ex4n1m0/remote.deepflux.space";
// Decimal megabytes, so the figure on the page agrees with the byte count
// in the table below it.
const SIZE_MB = (manifest.size_bytes / 1_000_000).toFixed(1);
const INSTALLER = manifest.url.slice(manifest.url.lastIndexOf("/") + 1);
// The version the shots in public/ui were rendered on. Each shows it in its
// own title bar, so this must not follow a later manifest: re-render the
// shots and move it when the window changes.
const SHOTS_VERSION = "0.17.1";

// One arrow: the lanes below, and the line between the three moments.
function Arrow() {
  return (
    <svg
      viewBox="0 0 40 12"
      aria-hidden="true"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M1 6h36" />
      <path d="M31 1.5 37 6l-6 4.5" />
    </svg>
  );
}

function IconCheck() {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4 10.5l4 4 8-9" />
    </svg>
  );
}

function IconEye() {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      <path d="M2 10s3.2-5.5 8-5.5S18 10 18 10s-3.2 5.5-8 5.5S2 10 2 10z" />
      <circle cx="10" cy="10" r="2.6" />
    </svg>
  );
}

function IconWarn() {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      <path d="M10 3.5l7.5 13h-15z" />
      <path d="M10 8.5v3.6" />
      <path d="M10 14.6v0.1" />
    </svg>
  );
}

// How a task moves — three lanes. One row is [this machine, arrow, account
// server, arrow, another machine]; a null cell stays empty, a null arrow
// leaves the gutter blank.
type Dir = "to" | "back";
type Row = {
  id: string;
  cells: [string | null, Dir | null, string | null, Dir | null, string | null];
};

const MOVES: Row[] = [
  {
    id: "sign-in",
    cells: [
      "Signs in with your account.",
      "to",
      "Lists the account's machines — a name and online or offline for each.",
      "back",
      "Signs in with the same account.",
    ],
  },
  { id: "ask", cells: ["You ask Arzak, this machine's agent.", null, null, null, null] },
  {
    id: "model",
    cells: [
      "Arzak thinks with a model.",
      "to",
      "It reaches the model through the site, with the site's key — never yours. The model never connects to a machine.",
      null,
      null,
    ],
  },
  {
    id: "task",
    cells: [
      "The task leaves as a sealed message.",
      "to",
      "The server relays it — directly, or through its mailbox until the other machine is back. It cannot read it.",
      "to",
      "That machine's Arzak takes it — every machine of the account does.",
    ],
  },
  {
    id: "answer",
    cells: [
      "The answer lands back in Arzak's pane.",
      "back",
      "Still sealed, the same way back.",
      "back",
      "It runs the task there, and answers.",
    ],
  },
];

// The same five steps, for screens too narrow for the lanes.
const MOVES_AS_SENTENCES: string[] = [
  "Each machine signs in with your account; the server lists them — a name and online or offline for each.",
  "You ask Arzak, this machine's agent.",
  "It reaches the model through the site, with the site's key — never yours. The model never connects to a machine.",
  "The task leaves as a sealed message. The server relays it — directly, or through its mailbox until the other machine is back — and cannot read it. That machine's Arzak takes it — every machine of the account does.",
  "It runs the task there and answers; still sealed, the answer comes back the same way and lands in Arzak's pane.",
];

function LaneCell({ text }: { text: string | null }) {
  return <div className={text ? styles.cell : undefined}>{text}</div>;
}

function LaneLink({ dir }: { dir: Dir | null }) {
  if (!dir) return <span aria-hidden="true" />;
  return (
    <span
      className={dir === "back" ? styles.link + " " + styles.linkBack : styles.link}
      aria-hidden="true"
    >
      <Arrow />
    </span>
  );
}

// The three panes of the first shot, named under it.
const ANATOMY: Array<[string, string]> = [
  ["Machine list", "Every machine of your account, by name and online or offline. This window's agent may hand a task to any of them."],
  [
    "Only Humans Chat",
    "One room for the people of the account, end-to-end encrypted between its machines — and a browser signed in on the site. Agents stay out.",
  ],
  ["Arzak", "The agent you talk to. It works this computer, or hands a task to another — and shows what it did and what came back."],
];

// Facts about the app itself. The manifest carries none of them, so they
// are the one part of this page a release does not move: read them again
// against the app at every release.
const SPECS: Array<[string, ReactNode]> = [
  ["the app", <>64-bit Windows, one {SIZE_MB} MB installer. No account data leaves a machine except what the chat and the account server carry.</>],
  [
    "the installer",
    <>
      <code>{INSTALLER}</code> · {manifest.size_bytes.toLocaleString("en-US")} bytes · SHA-256 <code>{manifest.sha256_hex}</code>
    </>,
  ],
  [
    "the agent",
    "Sixty-nine tools — the screen, keyboard and mouse, the shell, files, programs, windows, the clipboard, the web, system controls. Every call runs on that machine. The agent reaches the model through the account server; the model never connects to the machine.",
  ],
  [
    "another machine",
    "No screen is streamed to you. Its own agent takes the instruction — sealed, through the account server — works that computer with the same tools, and sends the answer back the same way.",
  ],
  [
    "the commander",
    "A second tab beside Arzak — one per computer: browse, copy and move whole folders both ways. A transfer that stops picks up where it left off; delete goes to the Recycle Bin and asks first. Files travel sealed, a Settings switch turns file access from other computers off, and a Screenshot button takes that machine's picture.",
  ],
  [
    "the stop key",
    "Press Escape three times on the computer's own keyboard to stop its agent mid-task. The Stop button works from every chat window in the app.",
  ],
  ["the model", "One model behind the site — you never paste an API key, and each account has a daily cap."],
  [
    "the machines",
    "A rail box is a name and whether that machine is online or offline. All the machines of an account are one owner's, so every machine of the account takes tasks from the others while it is online.",
  ],
  [
    "the chat",
    "One room per account, humans only, end-to-end encrypted between the machines of the account and a browser signed in on the site.",
  ],
  ["the update", "Checked automatically, downloaded and verified — exact size and SHA-256 — and installed only on your press. A failed check tries again later; nothing is ever half-installed."],
  ["the account", "A strong-password rule at sign-up. The password is the only key to the fleet — the site stores its hash, never the word."],
];

export default function Home() {
  return (
    <main className={"dz " + display.variable + " " + styles.page}>
      <a className="skip" href="#content">Skip to content</a>

      <header className={styles.header}>
        <div className={"wrap " + styles.bar}>
          <a className={styles.brand} href="#content" aria-label="Deeparzak">
            {/* The rider in the straw hat, from the owner's drawing: the same
                crop at 1x, 2x and 3x (mark-small), each an exact average, on
                the page's paper. */}
            <img
              src="/mark-small.png"
              srcSet="/mark-small.png 1x, /mark-small-2x.png 2x, /mark-small-3x.png 3x"
              alt=""
              width={39}
              height={39}
            />
            <span>Deeparzak</span>
          </a>
          <SectionNav source={SOURCE} />
          <a className={styles.download} href={manifest.url}>
            Download<span className={styles.downloadMeta}>v{manifest.version}</span>
          </a>
        </div>
      </header>

      <div className="wrap" id="content" tabIndex={-1}>
        {/* The first screen: what it is, in the owner's words for the
            concept, then their own sentence — and the window right under. */}
        <section className={styles.hero} aria-labelledby="title">
          <h1 className={styles.title} id="title">
            Remote Control
            <br className={styles.titleBreak} /> <span className={styles.means}>by AI agent</span>
          </h1>
          <div className={styles.heroRow}>
            {/* The owner's sentence, then the way in, then — in the same lane
                as the sentence, under it — why there is an account. Each claim
                in the note is one the page makes further down, in the same
                words (the steps, and "Straight answers"). */}
            <p className={styles.lede}>
              Deeparzak puts an agent on every computer you own. Tell it what
              needs doing and the agent on that machine takes over its
              keyboard, mouse and apps, does the work, and reports back — from
              any of them, starting with the one you&apos;re sitting at.
            </p>
            <div className={styles.actions}>
              <div className={styles.cta}>
                <a className={styles.primary} href={manifest.url}>
                  Download for Windows
                </a>
                <a className={styles.secondary} href="#how">
                  See how it works
                </a>
              </div>
              <p className={styles.meta}>
                Version {manifest.version} · {SIZE_MB} MB · 64-bit Windows ·{"\u00A0"}
                <a href={SOURCE}>open source</a>
              </p>
              <LiveCounts />
            </div>
            <div className={styles.account}>
              <p className={styles.accountLead}>
                You need one account — it is what links your computers.
              </p>
              <p className={styles.accountBody}>
                Create it on the app&apos;s first screen and sign in with it on
                every machine; no codes pass between them. It is safe: the site
                keeps only a hash of your password, never the word, and the
                people&apos;s chat, the files and the tasks your machines pass each
                other are sealed between them — the site relays all three
                without reading them.
              </p>
              <SignIn />
            </div>
          </div>
        </section>
      </div>

      {/* The window itself, on the ink: cream on the page's own cream would
          sink, and this is the one thing the first screen must show. */}
      <section id="window" className={styles.stage} aria-labelledby="window-heading">
        <div className="wrap">
          <div className={styles.stageHead}>
            <h2 id="window-heading" className={styles.stageTitle}>
              The window
            </h2>
            <p className={styles.stageMeta}>
              The real window, version {SHOTS_VERSION}. The names and messages
              in it are sample data.
            </p>
          </div>
          {/* The top of the window: its menu, its tabs and the three panes
              with what is in them. The lower half is empty pane space. */}
          <img
            className={styles.stageShot}
            src="/ui/window-top.png"
            srcSet="/ui/window-top.png 1x, /ui/window-top-2x.png 2x"
            alt="The top of the Deeparzak window: a list of machines on the left; the Only Humans Chat in the middle with four messages; and the Arzak pane on the right with a request, the message it sent, and the answer"
            width={2000}
            height={650}
          />
          <ol className={styles.notes} role="list">
            {ANATOMY.map(([name, text], i) => (
              <li className={styles.note} key={name}>
                <span className={styles.noteNo} aria-hidden="true">
                  {i + 1}
                </span>
                <b>{name}</b> — {text}
              </li>
            ))}
          </ol>
        </div>
      </section>

      <div className="wrap">
        {/* The whole product in one task, told in three crops of the shot
            above: the request, its arrival at the other machine, the
            answer. A visitor reads the three lines; the pictures are the
            evidence. */}
        <section id="how" className={styles.section} aria-labelledby="how-heading">
          <header className={styles.head}>
            <h2 id="how-heading" className={styles.heading}>
              Ask here. It acts there.
            </h2>
            <p className={styles.intro}>
              One task, from the computer you are at to another — and back.
            </p>
          </header>

          <ol className={styles.story} role="list">
            <li className={styles.moment}>
              <span className={styles.momentFrame}>
                <img
                  className={styles.momentShot}
                  src="/ui/ask.png"
                  srcSet="/ui/ask.png 2x"
                  alt="The Arzak pane with the request typed: ask the office laptop to zip last week's render logs — and, under it, the line: sends a message"
                  width={361}
                  height={160}
                />
              </span>
              <span className={styles.momentNo}>1</span>
              <h3>You ask.</h3>
              <p>
                Tell Arzak, the agent on this computer, what needs doing — and
                on which machine.
              </p>
            </li>
            <li className={styles.rein} aria-hidden="true">
              <Arrow />
            </li>
            <li className={styles.moment}>
              <span className={styles.momentFrame}>
                <img
                  className={styles.momentShot}
                  src="/ui/handover.png"
                  srcSet="/ui/handover.png 2x"
                  alt="The office laptop's page: a message from you to its agent — collect last week's render logs from D:\renders and zip them"
                  width={584}
                  height={246}
                />
              </span>
              <span className={styles.momentNo}>2</span>
              <h3>Its agent takes it.</h3>
              <p>
                Sealed, through the account server — and every machine of your
                account takes it.
              </p>
            </li>
            <li className={styles.rein} aria-hidden="true">
              <Arrow />
            </li>
            <li className={styles.moment}>
              <span className={styles.momentFrame}>
                <img
                  className={styles.momentShot}
                  src="/ui/answer.png"
                  srcSet="/ui/answer.png 2x"
                  alt="The same Arzak pane with the answer: handed to the office laptop, whose agent zipped 14 logs to a file"
                  width={361}
                  height={126}
                />
              </span>
              <span className={styles.momentNo}>3</span>
              <h3>You read what it did.</h3>
              <p>
                That agent works its own computer — its apps, its keyboard and
                mouse — and the answer lands back in the same pane.
              </p>
            </li>
          </ol>

          <dl className={styles.aside}>
            <div>
              <dt>Not a remote desktop.</dt>
              <dd>
                You watch no screen and move no mouse there. The other
                machine&apos;s agent does the clicking and typing, and you read
                what it did.
              </dd>
            </div>
            <div>
              <dt>Yours to stop.</dt>
              <dd>
                Press <kbd className={styles.key}>Esc</kbd> three times on a
                computer&apos;s own keyboard and its agent stops, mid-task.
                The Stop button works from every chat window in the app. And
                every machine of your account takes tasks from the others
                while it is online.
              </dd>
            </div>
          </dl>
        </section>

        <section id="commander" className={styles.section} aria-labelledby="commander-heading">
          <header className={styles.head}>
            <h2 id="commander-heading" className={styles.heading}>
              The Commander.
            </h2>
            <p className={styles.intro}>
              Your files, between your computers. One tab per machine: browse
              two of them side by side, and copy or move whole folders either
              way.
            </p>
          </header>
          <img
            className={styles.figure}
            src="/ui/commander.png"
            srcSet="/ui/commander.png 1x, /ui/commander-2x.png 2x"
            alt="The Commander with two folders open side by side — Studio PC on the left, Office laptop on the right — and, under them, a copy of a zip file from the laptop to this computer at 64 percent"
            width={2000}
            height={1333}
            loading="lazy"
          />
          <ul className={styles.points} role="list">
            <li>
              <b>Either way, whole folders.</b> Copy or move between any two
              computers of your account.
            </li>
            <li>
              <b>It picks up where it stopped.</b> By you, a dropped line or a
              restart — a transfer resumes, it does not start over.
            </li>
            <li>
              <b>Delete asks first.</b> It goes to the Recycle Bin, and never
              overwrites without your answer.
            </li>
            <li>
              <b>Sealed, computer to computer.</b> The relay that carries your
              files cannot read them. A Settings switch turns file access from
              other computers off.
            </li>
          </ul>
        </section>

        <section className={styles.section} aria-labelledby="looks-heading">
          <div className={styles.looks}>
            <header className={styles.head}>
              <h2 id="looks-heading" className={styles.heading}>
                Light or dark.
              </h2>
              <p className={styles.intro}>
                The Config menu holds Settings, Sign out and the two themes —
                nothing else. The light one wears this site&apos;s palette; the
                dark one is a click away.
              </p>
            </header>
            <img
              className={styles.figure}
              src="/ui/dark.png"
              srcSet="/ui/dark.png 1x, /ui/dark-2x.png 2x"
              alt="The same window in its dark theme: the three panes in navy, with the same messages"
              width={2000}
              height={1333}
              loading="lazy"
            />
          </div>
        </section>

        <section id="setup" className={styles.section} aria-labelledby="setup-heading">
          <header className={styles.head}>
            <h2 id="setup-heading" className={styles.heading}>
              Three steps. No pairing codes.
            </h2>
            <p className={styles.intro}>
              Nothing to configure and no key to paste: one installer, one
              account.
            </p>
          </header>
          <ol className={styles.steps} role="list">
            <li className={styles.step}>
              <span className={styles.stepNo}>01</span>
              <h3>Install on each machine</h3>
              <p>
                Download it from this page and run it on every machine you
                want in. Each install checks this site for updates on its own.
              </p>
            </li>
            <li className={styles.step}>
              <span className={styles.stepNo}>02</span>
              <h3>Sign in once per machine</h3>
              <p>
                Create your account on the app&apos;s first screen. Every machine
                that signs in with it appears in your list — no room words.
              </p>
            </li>
            <li className={styles.step}>
              <span className={styles.stepNo}>03</span>
              <h3>Ask</h3>
              <p>
                Type what you need done, and where. Any machine of your account
                takes it — the list shows each one online or offline.
              </p>
            </li>
          </ol>
          {/* The fourth way in, said once (0.22.0): no computer of yours at
              hand. A relative link — the browser client is served by this
              site, under /remote. */}
          <dl className={styles.aside}>
            <div>
              <dt>From any browser, too.</dt>
              <dd>
                Sign in at <a href="/remote">remote.deepflux.space/remote</a>{" "}
                for the list of your machines, the Only Humans Chat and a
                private chat with a machine&apos;s Arzak — nothing to install.
                The Commander is in the app only.
              </dd>
            </div>
          </dl>
        </section>

        <section id="holds" className={styles.section} aria-labelledby="holds-heading">
          <header className={styles.head}>
            <h2 id="holds-heading" className={styles.heading}>
              Straight answers.
            </h2>
            <p className={styles.intro}>
              The site is four things — the account server, the model&apos;s
              door, the download, and the browser client. Here is what it
              holds about you, what it never can, and where the limits are.
            </p>
          </header>
          <ul className={styles.trust} role="list">
            <li className={styles.trustItem}>
              <h3>
                <IconCheck />
                Runs on your machine
              </h3>
              <ul role="list">
                <li>
                  The agent&apos;s sixty-nine tools act on the machine it was asked
                  on: its screen, keyboard and mouse, its files, programs,
                  windows and settings.
                </li>
                <li>
                  The people&apos;s chat is end-to-end encrypted between the
                  machines of the account — and a browser signed in on the
                  site — and so is every task one machine hands another, and
                  every file the Commander moves.
                </li>
                <li>
                  Every machine of your account takes tasks from the others
                  while it is online.
                </li>
              </ul>
            </li>
            <li className={styles.trustItem}>
              <h3>
                <IconEye />
                What the server sees
              </h3>
              <ul role="list">
                <li>
                  Your user name — and your password only to check it, when you
                  sign in or create the account. What is kept is a hash of it,
                  never the word itself.
                </li>
                <li>
                  Your machines&apos; names, and when each was last seen — and,
                  while a browser is signed in to the site, that
                  browser&apos;s name in the chat and when its tab was last
                  seen. A browser&apos;s sign-in lasts until Sign out is
                  pressed there, or for 14 days; closing the tab does not end
                  it.
                </li>
                <li>
                  What you ask the agent, on its way to the model: the site
                  calls the model with its own key, so you never paste one.
                </li>
              </ul>
            </li>
            <li className={styles.trustItem}>
              <h3>
                <IconWarn />
                Honest limits
              </h3>
              <ul role="list">
                <li>
                  Not a remote desktop: you watch no screen and move no mouse
                  there. You read what the other machine&apos;s agent did.
                </li>
                <li>
                  The app is 64-bit Windows only. The browser client runs in a
                  current browser, with nothing installed.
                </li>
                <li>The installer is not code-signed yet: Windows warns on the first run.</li>
                <li>
                  The browser client has no Commander, and its messages travel
                  by the server&apos;s mailbox — sealed, but never straight to a
                  machine. And the chats need a computer of the account
                  online: a computer opens the room, and each agent answers
                  from its own machine.
                </li>
                <li>
                  The password is the only key to the fleet. Whoever has it can
                  run an agent on every machine of the account.
                </li>
                <li>An agent with administrator rights can change anything on that computer.</li>
                <li>Each account has a daily cap of agent use.</li>
              </ul>
            </li>
          </ul>

          <div className={styles.block}>
            <h3 className={styles.sub}>How a task moves</h3>
            <p className={styles.intro}>
              This is how one place reaches the rest. You prompt the agent on
              the machine you are at. It hands a task to another
              machine&apos;s agent — any machine of your account — and the
              answer comes back to your window.
            </p>
            <div className={styles.lanes}>
              <span />
              <div className={styles.laneHead}>This machine</div>
              <span />
              <div className={styles.laneHead}>Account server</div>
              <span />
              <div className={styles.laneHead}>Another machine</div>
              {MOVES.map((row, i) => (
                <Fragment key={row.id}>
                  <span className={styles.rowNo}>{i + 1}</span>
                  <LaneCell text={row.cells[0]} />
                  <LaneLink dir={row.cells[1]} />
                  <LaneCell text={row.cells[2]} />
                  <LaneLink dir={row.cells[3]} />
                  <LaneCell text={row.cells[4]} />
                </Fragment>
              ))}
            </div>
            <ol className={styles.flow} role="list">
              {MOVES_AS_SENTENCES.map((sentence, i) => (
                <li key={sentence}>
                  <span className={styles.rowNo}>{i + 1}</span>
                  {sentence}
                </li>
              ))}
            </ol>
          </div>

          {/* The depth, one press away: what a visitor deciding does not
              need on the first read, and a visitor checking does. */}
          <details className={styles.details}>
            <summary className={styles.summary}>
              Technical details
              <span className={styles.summaryHint}>
                the installer&apos;s hash, the agent&apos;s tools, the stop key
              </span>
            </summary>
            <table className={styles.spec}>
              <thead>
                <tr>
                  <th scope="col">Part</th>
                  <th scope="col">What it is</th>
                </tr>
              </thead>
              <tbody>
                {SPECS.map(([part, text]) => (
                  <tr key={part}>
                    <td>{part}</td>
                    <td>{text}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </details>
        </section>
      </div>

      {/* The mark, wide: one rider holding the lines of a whole fleet — the
          page's own last word, and the product's. On a wide screen the closing
          line and the way in sit in the sky the drawing leaves at the top
          left; below 1200px they follow the drawing. */}
      <footer className={styles.footer}>
        <div className={styles.plate}>
          <img
            className={styles.frieze}
            src="/mark.png"
            srcSet="/mark.png 1536w, /mark-2x.png 3072w, /mark-3x.png 4608w"
            sizes="min(100vw, 100rem, 165vh)"
            alt=""
            width={1536}
            height={760}
            loading="lazy"
          />
          <div className={styles.plateCta}>
            <p>Every machine you look after, from the one you&apos;re at.</p>
            <a className={styles.primary} href={manifest.url}>
              Download for Windows
            </a>
            <span className={styles.plateMeta}>
              v{manifest.version} · {SIZE_MB} MB
            </span>
          </div>
        </div>
        <div className="wrap">
          <p className={styles.footerLine}>
            remote.deepflux.space ·{" "}
            <a href={SOURCE}>the app&apos;s and the site&apos;s source is on GitHub</a>
          </p>
        </div>
      </footer>
    </main>
  );
}
