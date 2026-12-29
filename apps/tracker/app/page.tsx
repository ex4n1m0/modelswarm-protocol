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
// Redesign, 2026-12-22, on the owner's word that the page did not please
// ("go online and do a research for a proper website design"): the title
// says what this is — "Remote Control" over "by AI agent", the owner's own
// simplification of their words for the concept ("AI Agent remote computer
// control"); the real window stands on the page; one task is told in three
// crops of it; and the headings wear Young Serif.
//
// Streamlined, 2026-12-28 (ADR-052), on the owner's word: "make it simpler
// and more function focused, make it bolder that an account is needed and
// the benefits, sharper and direct, less words to say more". The page had
// grown to six sections under its window band and about 1,400 visible
// words, 184 of them in the first screen, and the account — the one thing a
// visitor must have — was a small note. What the reading research says (Nielsen Norman Group, "How
// Little Do Users Read?"): a visitor reads at most 28% of the words, 20% is
// likelier, and half the information only on a page of 111 words or less.
// So the first screen is two things side by side: what the product is and
// the download, on the paper — and the account, on the ink: that it is
// required, what it gives, and the sign-in box. Below it, four sections
// instead of six, and each fact is said once. Gone: "Light or dark" (a row
// of the table now) and the lanes of "How a task moves" (the three crops
// say it; and the lanes said the server "cannot read", which the page must
// not — ADR-052 lists what each sentence about privacy may say).
//
// The owner's sentence about the product is kept word for word, up to its
// dash; the part after it ("from any of them, starting with the one you're
// sitting at") is said in shorter words under it.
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
// the same release. The account panel says so, under "Any browser", and
// "What to know" carries the browser client's own limits.
//
// The shots in public/ui are the real 0.17.1 window: its own built bundle
// (apps/desktop/dist) rendered with sample data behind its bridge, at
// 2000 × 1333, once at 1x and once at 2x — no pixel of them is drawn by
// hand. The names, messages, folders and sizes in them are sample data,
// and the page says so under the first shot.
//
// The sign-in box (the owner's order of 2026-12-27: the login on the
// landing page), in the account panel: the page's third client island
// (app/sign-in.tsx). It collects the user name and the password and hands
// them to the browser client through the document's memory
// (lib/browser/handoff.ts) — the landing itself sends no request of its own
// and keeps nothing; /remote signs in, as from its own form. Because of
// the box, the landing carries the browser client's policy too
// (next.config.mjs).

import type { ReactNode } from "react";
import type { Metadata, Viewport } from "next";
import localFont from "next/font/local";
import manifest from "../public/latest.json";
import { DESCRIPTION, SITE_NAME, SITE_URL, TITLE } from "./site";
import { LiveCounts } from "./live-counts";
import { SectionNav } from "./section-nav";
import SignIn from "./sign-in";
import { SignupSeats } from "./signup-seats";
import { WorldPopulation } from "./world-population";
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
// in the table.
const SIZE_MB = (manifest.size_bytes / 1_000_000).toFixed(1);
const INSTALLER = manifest.url.slice(manifest.url.lastIndexOf("/") + 1);
// The version the shots in public/ui were rendered on. Each shows it in its
// own title bar, so this must not follow a later manifest: re-render the
// shots and move it when the window changes.
const SHOTS_VERSION = "0.17.1";

// One arrow: the line between the three moments.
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

// The three panes of the window, named under it.
const ANATOMY: Array<[string, string]> = [
  ["Machines", "Every computer of your account, online or offline."],
  ["Only Humans Chat", "The people’s room. Agents stay out."],
  ["Arzak", "The agent you talk to — here, or on another machine."],
];

// What the account gives — the account panel's three lines.
const BENEFITS: Array<[string, ReactNode]> = [
  ["One sign-in.", <>Every machine that signs in with it joins your list — no pairing codes.</>],
  [
    "Any browser.",
    <>
      Your machines, chats and Arzak at <a href="/remote">remote.deepflux.space/remote</a> — nothing to
      install.
    </>,
  ],
  [
    "Private.",
    <>
      The site keeps only a hash of your password. Your Only Humans Chat and tasks are sealed between your
      machines and a browser signed in on the site, files between your machines — the site relays all three
      without reading.
    </>,
  ],
];

// What a visitor should know before they start — said once, here.
const KNOW: Array<[string, string]> = [
  [
    "The site sees",
    "your user name, your machines’ names and when each was last seen — and what you ask Arzak, on its way to the model. It calls the model with its own key, so you never paste one.",
  ],
  [
    "A signed-in browser",
    "shows the site its name in the chat and when its tab was last seen. Its sign-in lasts until Sign out is pressed there, or for 14 days; closing the tab does not end it.",
  ],
  [
    "Your password",
    "is read only to check it. What is kept is a hash, never the word. It is the only key to the fleet: whoever has it can run an agent on every machine of the account.",
  ],
  [
    "The chats",
    "need a computer of your account online: a computer opens the room, and each agent answers from its own machine.",
  ],
  [
    "The app is Windows",
    "64-bit only, and the installer is not code-signed yet — Windows warns on the first run. The browser client runs in a current browser, with no Commander; its messages travel by the server’s mailbox — sealed, but never straight to a machine.",
  ],
  [
    "An agent with administrator rights",
    "can change anything on that computer. Each account has a daily cap of agent use.",
  ],
];

// Facts about the app itself, one press away. The manifest carries none of
// them, so they are the one part of this page a release does not move: read
// them again against the app at every release. (Read on 2026-12-28 for
// ADR-052: every row against the app's and the site's code.)
const SPECS: Array<[string, ReactNode]> = [
  [
    "the app",
    <>
      64-bit Windows, one {SIZE_MB} MB installer. No account data leaves a machine except what the chat and the
      account server carry.
    </>,
  ],
  [
    "the installer",
    <>
      <code>{INSTALLER}</code> · {manifest.size_bytes.toLocaleString("en-US")} bytes · SHA-256 <code>{manifest.sha256_hex}</code>
    </>,
  ],
  [
    "the agent",
    "Tools for the screen, keyboard and mouse, the shell, files, programs, windows, the clipboard, the web and system controls. Every call runs on that machine. The model is reached through the account server, and never connects to the machine.",
  ],
  [
    "another machine",
    "No screen is streamed to you. Its own agent takes the instruction — sealed, through the account server — works that computer with the same tools, and sends the answer back the same way. One that is offline gets its task when it is back: the server’s mailbox keeps it for a day.",
  ],
  [
    "the commander",
    "A second tab beside Arzak — one per computer: browse, copy and move whole folders both ways. A transfer that stops picks up where it left off. Delete asks first, then goes to the Recycle Bin — or, where a drive’s is off, for good: the question says which. Files travel sealed, a Settings switch turns file access from other computers off, and a Screenshot button takes that machine’s picture.",
  ],
  [
    "the stop key",
    "Press Escape three times on the computer’s own keyboard to stop its agent mid-task. The Stop button works from every chat window in the app.",
  ],
  ["the model", "One model behind the site — you never paste an API key, and each account has a daily cap."],
  [
    "the machines",
    "A rail box is a name and whether that machine is online or offline. All the machines of an account are one owner’s, so every machine of the account takes tasks from the others while it is online.",
  ],
  [
    "the chat",
    "One room per account, humans only, sealed between the machines of the account and a browser signed in on the site — the site relays it without reading.",
  ],
  [
    "the update",
    "Checked automatically, downloaded and verified — exact size and SHA-256 — and installed only on your press. A failed check tries again later; nothing is ever half-installed.",
  ],
  [
    "the account",
    "A strong-password rule at sign-up. The password is the only key to the fleet — the site stores its hash, never the word.",
  ],
  [
    "the menu",
    "The Config menu holds Settings, Sign out and the two themes — light, like this page, or dark.",
  ],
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
          <SectionNav />
          <a className={styles.download} href={manifest.url}>
            Download<span className={styles.downloadMeta}>v{manifest.version}</span>
          </a>
        </div>
      </header>

      {/* The first screen, two things side by side: what the product is and
          the way in, on the paper — and the account, on the ink. The account
          is the one thing a visitor must have, so it is said here, first,
          and in the page's own inks inverted. */}
      <div className={styles.first} id="content" tabIndex={-1}>
        <section className={styles.say} aria-labelledby="title">
          <h1 className={styles.title} id="title">
            Remote Control
            <br className={styles.titleBreak} /> <span className={styles.means}>by AI agent</span>
          </h1>
          {/* The owner's sentence, word for word up to its dash; the part
              after it, in ten words under it. */}
          <p className={styles.lede}>
            Deeparzak puts an agent on every computer you own. Tell it what needs doing and the agent
            on that machine takes over its keyboard, mouse and apps, does the work, and reports back.
          </p>
          <p className={styles.anywhere}>Ask from any of them — or from this browser.</p>
          <div className={styles.actions}>
            <a className={styles.primary} href={manifest.url}>
              Download for Windows
            </a>
            <p className={styles.meta}>
              Version {manifest.version} · {SIZE_MB} MB · 64-bit Windows{"\u00A0"}·{" "}
              <a href={SOURCE}>source on GitHub</a>
            </p>
            <LiveCounts />
          </div>
        </section>

        <section className={styles.account} aria-labelledby="account-heading">
          <p className={styles.accountEyebrow}>Account required</p>
          <h2 className={styles.accountTitle} id="account-heading">
            One account. Every computer you own.
          </h2>
          {/* Each claim here is one the page makes again where it belongs:
              the sealing in "What to know" and the table, the browser in
              "What to know". */}
          <ul className={styles.benefits} role="list">
            {BENEFITS.map(([label, text]) => (
              <li key={label}>
                <b>{label}</b> {text}
              </li>
            ))}
          </ul>
          {/* The sign-up policy, in the account's own words (ADR-053): how
              many of the first open accounts are left, and that after them
              sign-up is by invitation — the real count, from /api/v1/stats,
              rendered only when it could be read. */}
          <SignupSeats />
          <SignIn />
        </section>

        {/* The top of the real window, under the way in — the product in the
            first screen — and its three panes named under it. The lower half
            of the window is empty pane space. On a phone it follows the
            account, which comes first there. */}
        <section id="window" className={styles.window} aria-labelledby="window-heading">
          <h2 id="window-heading" className="sr-only">
            The window
          </h2>
          <img
            className={styles.windowShot}
            src="/ui/window-top.png"
            srcSet="/ui/window-top.png 1x, /ui/window-top-2x.png 2x"
            alt="The top of the Deeparzak window: a list of machines on the left; the Only Humans Chat in the middle with four messages; and the Arzak pane on the right with a request, the message it sent, and the answer"
            width={2000}
            height={650}
          />
          <p className={styles.windowMeta}>
            The real window, version {SHOTS_VERSION}. Names and messages in it are sample data.
          </p>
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
        </section>
      </div>

      <div className="wrap">
        {/* The whole product in one task, told in three crops of the window
            above: the request, its arrival at the other machine, the
            answer. A visitor reads the three lines; the pictures are the
            evidence. */}
        <section id="how" className={styles.section} aria-labelledby="how-heading">
          <header className={styles.head}>
            <h2 id="how-heading" className={styles.heading}>
              Ask here. It acts there.
            </h2>
            <p className={styles.intro}>One task, from the computer you are at to another — and back.</p>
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
              <p>Tell Arzak, the agent on this computer, what needs doing — and on which machine.</p>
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
              <p>Sealed, through the account server — every machine of your account takes it, an offline one when it is back.</p>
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
              <p>That agent works its own computer — its apps, its keyboard and mouse — and the answer lands back in the same pane.</p>
            </li>
          </ol>

          {/* What a visitor would otherwise have to ask: it is not a remote
              desktop, and it can be stopped. */}
          <dl className={styles.aside}>
            <div>
              <dt>Not a remote desktop.</dt>
              <dd>
                You watch no screen and move no mouse there. The other machine’s agent does the clicking and
                typing, and you read what it did.
              </dd>
            </div>
            <div>
              <dt>Yours to stop.</dt>
              <dd>
                Press <kbd className={styles.key}>Esc</kbd> three times on a computer’s own keyboard and its agent
                stops, mid-task. The Stop button works from every chat window in the app. And every machine of
                your account takes tasks from the others while it is online.
              </dd>
            </div>
          </dl>
        </section>

        <section id="setup" className={styles.section} aria-labelledby="setup-heading">
          <header className={styles.head}>
            <h2 id="setup-heading" className={styles.heading}>
              Three steps. No pairing codes.
            </h2>
            <p className={styles.intro}>Nothing to configure and no key to paste.</p>
          </header>
          <ol className={styles.steps} role="list">
            <li className={styles.step}>
              <span className={styles.stepNo}>01</span>
              <h3>Install on each machine</h3>
              <p>Run the installer on every machine you want in. Each install checks for updates on its own.</p>
            </li>
            <li className={styles.step}>
              <span className={styles.stepNo}>02</span>
              <h3>Sign in once per machine</h3>
              <p>Create your account here on the website, or on the app’s first screen. Every machine that signs in with it appears in your list.</p>
            </li>
            <li className={styles.step}>
              <span className={styles.stepNo}>03</span>
              <h3>Ask</h3>
              <p>Type what you need done, and where. The list shows which machines are online.</p>
            </li>
          </ol>
        </section>

        <section id="commander" className={styles.section} aria-labelledby="commander-heading">
          <header className={styles.head}>
            <h2 id="commander-heading" className={styles.heading}>
              The Commander.
            </h2>
            <p className={styles.intro}>Your files, between your computers — two of them side by side, whole folders either way.</p>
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
              <b>Whole folders, either way.</b> Copy or move between any two computers of your account.
            </li>
            <li>
              <b>It picks up where it stopped.</b> Paused by you, a dropped line or a restart — a transfer
              resumes, it does not start over.
            </li>
            <li>
              <b>Delete asks first.</b> To the Recycle Bin — or, where a drive’s is off, for good: the
              question says which. And nothing overwrites without your answer.
            </li>
            <li>
              <b>Sealed, computer to computer.</b> The relay carries your files without reading them. A
              Settings switch turns file access from other computers off.
            </li>
          </ul>
        </section>

        {/* The site is four things — the account server, the model's door,
            the download, and the browser client. Here is what it holds about
            a person, and where the limits are — each said once. */}
        <section id="holds" className={styles.section} aria-labelledby="holds-heading">
          <header className={styles.head}>
            <h2 id="holds-heading" className={styles.heading}>
              What to know.
            </h2>
          </header>
          <dl className={styles.know}>
            {KNOW.map(([term, text]) => (
              <div key={term}>
                <dt>{term}</dt>
                <dd>{text}</dd>
              </div>
            ))}
          </dl>

          {/* The depth, one press away: what a visitor deciding does not
              need on the first read, and a visitor checking does. */}
          <details className={styles.details}>
            <summary className={styles.summary}>
              Technical details
              <span className={styles.summaryHint}>the installer’s hash, the agent’s tools, the stop key</span>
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

          {/* The world population, moving (the owner's order of 2026-12-30):
              the World Bank's mid-year estimate, one number — nothing else
              of theirs is shown or kept. */}
          <WorldPopulation />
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
            <p>Every machine you look after, from the one you’re at.</p>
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
            <a href={SOURCE}>the app’s and the site’s source is on GitHub</a>
          </p>
        </div>
      </footer>
    </main>
  );
}
