// Deeparzak landing (ADR-020, 2026-12-19). The ModelSwarm landing that
// lived at this root is superseded — the MSP product's own surfaces stay
// at their URLs (/reference, /api/*), and its census and download sections
// went with it. Copy contract (the standing rules, kept): honest tense,
// no engine or model-format names, no payments or credits, no live-status
// pills; the download's version, size and file are read from
// public/latest.json — the same manifest the app's updater reads — so the
// page cannot drift from what is published.
// The mark (public/mark.png) is the owner's own art, given 2026-12-19: one
// small rider holding the lines of a whole fleet of great beasts — the
// one he rides and the ones already airborne. The page wears the mark's own
// colors — the `.dz` scope in globals.css holds that palette.
// Enriched 2026-12-20 by the owner's direction: live download and account
// counters (real counts from /api/v1/stats — an exception to "no
// live-status pills", explicitly ordered), real shots of the window in its
// light theme, diagrams of the delegation and update flows, and a
// technical-details table. The shots are the real window; the chat lines
// and machine names in them are sample data, said so below the shot.
// Redesigned the same day: the layout lives in landing.module.css. The two
// diagrams are HTML and CSS — boxes that grow with their words — after the
// SVG pair let its labels spill outside their boxes. Every sentence the
// diagrams and the "what the site holds" block make was read off the app's
// code (agent_dm.rs: the task is a sealed direct message between the two
// machines' chat nodes, relayed by the account server's chat hub, directly
// or through its mailbox) and the installed build (not code-signed).
// Copy, 2026-12-21 (the owner, on a visitor's advice: "make it more clear
// … that this tool is for remote support … control many computers from one
// location"): the page now says first what it is FOR — many computers, one
// place, by agent rather than by a remote screen — and claims only what the
// agent's own tool list does (ADR-021: it looks at a screen, clicks, drags,
// types and presses keys, opens and drives apps). There is no remote
// desktop, and the page says so where a visitor would look for one.

import { Fragment, type ReactNode } from "react";
import type { Metadata, Viewport } from "next";
import manifest from "../public/latest.json";
import { DESCRIPTION, SITE_NAME, SITE_URL, TITLE } from "./site";
import { LiveCounts } from "./live-counts";
import { SectionNav } from "./section-nav";
import styles from "./landing.module.css";

// A phone's browser bar takes the paper too.
export const viewport: Viewport = { themeColor: "#EAE2D4" };

// 2026-12-20: the picture a link to this page shows beside itself — the
// landing's hero as a 1200 × 630 card (typeset in
// scripts/og-image/og-image.html, rendered to public/og-image.png). A page's
// `openGraph` replaces the root layout's in Next 15 rather than merging into
// it, so the address, the name and the sentence are said again — from the
// one module the layout reads too (app/site.ts).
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
// in the table below it (7,034,842 bytes).
const SIZE_MB = (manifest.size_bytes / 1_000_000).toFixed(1);
const INSTALLER = manifest.url.slice(manifest.url.lastIndexOf("/") + 1);
// The version the four shots in public/ui were captured on. They show it in
// their own title bar, so the caption must not follow a later manifest:
// re-capture the shots and move this when the window changes.
const SHOTS_VERSION = "0.16.4";

// One arrow, both diagrams; the lane links that return mirror it.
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
      "Lists the account's machines — a name and an on/off switch for each.",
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
      "That machine's Arzak takes it — only while its switch is on.",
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
  "Each machine signs in with your account; the server lists them — a name and an on/off switch for each.",
  "You ask Arzak, this machine's agent.",
  "It reaches the model through the site, with the site's key — never yours. The model never connects to a machine.",
  "The task leaves as a sealed message. The server relays it — directly, or through its mailbox until the other machine is back — and cannot read it. That machine's Arzak takes it, only while its switch is on.",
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

const STAGES: Array<[string, ReactNode]> = [
  ["Reads the manifest.", <><code>latest.json</code> names the version, the size and the SHA-256 of the installer.</>],
  ["Downloads the installer.", "From this site, in resumable parts — counted once, like a click on this page."],
  ["Checks it.", "Exact size and SHA-256. Anything else is deleted, and nothing is installed."],
  ["Stages it.", "Kept until you say so, and checked again at install."],
  ["Your press installs it.", "Restart & update: the installer runs, and the app reopens on the new version."],
];

const ANATOMY: Array<[string, string]> = [
  ["Machine list", "Every machine of the account, by name and on or off — whether this window's agent may hand it a task."],
  ["Only Humans Chat", "One room for the account, people only. End-to-end encrypted between its machines: the server relays it and cannot read it. Clear empties what this window shows."],
  ["Arzak", "The agent you talk to. It acts on this machine, or hands a task to another — and shows what it did and what came back."],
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
  ["the stop key", "Press Escape three times to stop the agent mid-task."],
  ["the model", "One model behind the site — you never paste an API key, and each account has a daily cap."],
  ["the machines", "A rail box is a name and an on/off switch. A switch is this window's agent's scope only — it binds no other machine."],
  ["the chat", "One room per account, humans only, end-to-end encrypted between the machines."],
  ["the update", "Checked automatically, downloaded and verified — exact size and SHA-256 — and installed only on your press. A failed check tries again later; nothing is ever half-installed."],
  ["the account", "A strong-password rule at sign-up. The password is the only key to the fleet — the site stores its hash, never the word."],
];

export default function Home() {
  return (
    <main className={"dz " + styles.page}>
      <a className="skip" href="#content">Skip to content</a>

      <header className={styles.header}>
        <div className={"wrap " + styles.bar}>
          <a className={styles.brand} href="#content" aria-label="Deeparzak">
            {/* The drawing only (object-fit crops the empty paper around it). */}
            <img src="/mark.png" alt="" width={58} height={20} />
            <span>Deeparzak</span>
          </a>
          <SectionNav source={SOURCE} />
          <a className={styles.download} href={manifest.url}>
            Download<span className={styles.downloadMeta}>v{manifest.version}</span>
          </a>
        </div>
      </header>

      <div className="wrap" id="content" tabIndex={-1}>
        <section className={styles.hero} aria-labelledby="title">
          <div>
            <p className={styles.kicker}>Remote support for all your computers</p>
            <h1 className={styles.title} id="title">
              One place.<br />Every machine.<br />Ask — it acts.
            </h1>
            <p className={styles.lede}>
              Deeparzak puts an agent on every computer you own. Tell it what
              needs doing and the agent on that machine takes over its
              keyboard, mouse and apps, does the work, and reports back — from
              any of them, starting with the one you&apos;re sitting at.
            </p>
            <div className={styles.cta}>
              <a className={styles.primary} href={manifest.url}>
                Download for Windows
              </a>
              <a className={styles.secondary} href="#how">
                See how it works
              </a>
            </div>
            <p className={styles.meta}>
              Version {manifest.version} · {SIZE_MB} MB · 64-bit Windows installer
            </p>
            <LiveCounts />
          </div>
          <div className={styles.heroArt}>
            <img
              src="/mark.png"
              alt="Deeparzak — a small rider holding the lines of a whole fleet of great beasts, from the one he rides to the ones already airborne"
              width={391}
              height={220}
            />
          </div>
        </section>

        <section id="window" className={styles.section} aria-labelledby="window-heading">
          <h2 id="window-heading" className={styles.heading}>The window</h2>
          <p className={styles.intro}>
            A rail of this account&apos;s machines, the people&apos;s chat, and the
            agent you talk to — in one window. The divider between the last
            two is yours to drag.
          </p>

          <figure className={styles.anatomy}>
            <div className={styles.cols + " " + styles.tags}>
              {ANATOMY.map(([name], i) => (
                <span className={styles.tag} key={name}>
                  <span className={styles.num}>{i + 1}</span>
                  {name}
                </span>
              ))}
            </div>
            <img
              className={styles.shot}
              src="/ui/window.png"
              alt="The Deeparzak window in its light theme: the machine list on the left with Studio PC and Office laptop, the Only Humans Chat pane in the middle with four sample messages, and the Arzak pane on the right with a sample request, the tool it used, and the answer"
              width={1200}
              height={800}
            />
            <figcaption className={styles.cols + " " + styles.notes}>
              {ANATOMY.map(([, text]) => (
                <span className={styles.note} key={text}>
                  {text}
                </span>
              ))}
            </figcaption>
          </figure>
          <p className={styles.fine}>
            The shots on this page are the real window, version {SHOTS_VERSION},
            in its two themes. The chat lines and machine names in them are
            sample data.
          </p>

          <div className={styles.split}>
            <div>
              <h3 className={styles.sub + " " + styles.splitTitle}>
                Another machine,
                <br />
                worked from here.
              </h3>
              <p className={styles.splitText}>
                Pick a machine from the rail and say what needs doing there —
                an install, a setting, a click through an app. Its agent does
                it, only where its switch is on, and the answer lands in the
                same pane. That switch binds only this window&apos;s agent — no
                other machine — and off is the default.
              </p>
            </div>
            <figure className={styles.figure}>
              <img
                className={styles.frame}
                src="/ui/delegate.png"
                alt="A machine picked from the rail: its name and online status, and a card for that machine's agent holding the task sent to it and the answer that came back"
                width={1156}
                height={486}
                loading="lazy"
              />
            </figure>
          </div>

          <h3 className={styles.sub}>Two looks, one menu.</h3>
          <p className={styles.intro}>
            The Config menu holds Settings and the two themes — nothing else.
            The light one wears this site&apos;s own palette; the dark one is a
            click away.
          </p>
          <div className={styles.looks}>
            <figure className={styles.look}>
              <img
                className={styles.frame}
                src="/ui/light.png"
                alt="The Arzak pane in the light theme: the request, the tool it used, and the answer"
                width={682}
                height={456}
                loading="lazy"
              />
              <figcaption>
                <b>Light theme</b> — the paper and the two inks of this site.
              </figcaption>
            </figure>
            <figure className={styles.look}>
              <img
                className={styles.frame}
                src="/ui/dark.png"
                alt="The same Arzak pane in the dark theme"
                width={682}
                height={456}
                loading="lazy"
              />
              <figcaption>
                <b>Dark theme</b> — the same pane, one click away.
              </figcaption>
            </figure>
          </div>
        </section>

        <section id="how" className={styles.section} aria-labelledby="how-heading">
          <h2 id="how-heading" className={styles.heading}>How it works</h2>
          <p className={styles.intro}>
            Hover a step — or tap it — to see its details.
          </p>
          <ol className={styles.steps} role="list">
            <li className={styles.step} tabIndex={0}>
              <span className={styles.stepNo}>01</span>
              <h3>Install on each machine</h3>
              <p>
                Download it from this page and run it on every machine you
                want in the fleet. Each install checks this site for updates
                on its own.
              </p>
            </li>
            <li className={styles.step} tabIndex={0}>
              <span className={styles.stepNo}>02</span>
              <h3>Sign in once per machine</h3>
              <p>
                Create your account on the app&apos;s first screen. Every
                machine that signs in with it appears in your list — no
                pairing codes, no room words.
              </p>
            </li>
            <li className={styles.step} tabIndex={0}>
              <span className={styles.stepNo}>03</span>
              <h3>Ask here — it acts there</h3>
              <p>
                Type what you need done, and where. The agent where you are
                can hand the job to the other machine&apos;s agent, which works
                that computer — its apps, its keyboard and mouse, its settings
                — when you&apos;ve turned that machine&apos;s <b>Agent
                Listens</b> switch on: off by default, yours to flip.
              </p>
            </li>
          </ol>

          <div className={styles.block}>
            <h3 className={styles.sub}>How a task moves</h3>
            <p className={styles.intro}>
              This is how one place reaches the rest. You prompt the agent on
              the machine you are at. It can hand a task to another
              machine&apos;s agent — only where that machine&apos;s person
              allows it — and the answer comes back to your window.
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

          <div className={styles.block}>
            <h3 className={styles.sub}>The update, verified</h3>
            <p className={styles.intro}>
              Every install checks this site on its own. One manifest names the
              version, the size and the SHA-256 of the installer — the same
              manifest this page&apos;s button reads — and only your press
              installs it.
            </p>
            <ol className={styles.pipe} role="list">
              {STAGES.map(([title, text], i) => (
                <li key={title}>
                  {i < STAGES.length - 1 && (
                    <span className={styles.pipeArrow} aria-hidden="true">
                      <Arrow />
                    </span>
                  )}
                  <span className={styles.pipeNo}>0{i + 1}</span>
                  <b>{title}</b>
                  {text}
                </li>
              ))}
            </ol>
          </div>
        </section>

        <section id="holds" className={styles.section} aria-labelledby="holds-heading">
          <h2 id="holds-heading" className={styles.heading}>What the site holds</h2>
          <p className={styles.intro}>
            The site is three things: the account server, the model&apos;s door,
            and the download. Here is what it holds about you — and what it
            never can.
          </p>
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
                  machines of the account — and so is every task one machine
                  hands another.
                </li>
                <li>
                  A machine takes a task only while its own person allows it,
                  and while the sending window&apos;s switch for it is on.
                </li>
              </ul>
            </li>
            <li className={styles.trustItem}>
              <h3>
                <IconEye />
                What the server sees
              </h3>
              <ul role="list">
                <li>Your user name and a hash of your password — never the word itself.</li>
                <li>Your machines&apos; names, and when each was last seen.</li>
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
                  there. The other machine&apos;s agent does the clicking and
                  typing, and you read what it did.
                </li>
                <li>The installer is not code-signed yet: Windows warns on the first run.</li>
                <li>
                  The password is the only key to the fleet. Whoever has it can
                  run an agent on every machine of the account.
                </li>
                <li>An agent with administrator rights can change anything on that computer.</li>
                <li>Each account has a daily cap of agent use.</li>
              </ul>
            </li>
          </ul>
        </section>

        <section id="facts" className={styles.section} aria-labelledby="facts-heading">
          <h2 id="facts-heading" className={styles.heading}>Technical details</h2>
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
        </section>

        <footer className={styles.footer}>
          <div className={styles.footerCta}>
            <p>Every machine you look after, from the one you&apos;re at.</p>
            <a className={styles.primary} href={manifest.url}>
              Download for Windows
            </a>
            <span>
              v{manifest.version} · {SIZE_MB} MB
            </span>
          </div>
          <p className={styles.footerLine}>
            remote.deepflux.space ·{" "}
            <a href={SOURCE}>the app&apos;s and the site&apos;s source is on GitHub</a>
          </p>
        </footer>
      </div>
    </main>
  );
}
