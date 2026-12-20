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
// light theme, flat diagrams of the delegation and update flows, and a
// technical-details table. The shots are the real window; the chat lines
// and machine names in them are sample data, said so below the grid.

import type { Viewport } from "next";
import manifest from "../public/latest.json";
import { LiveCounts } from "./live-counts";

// A phone's browser bar takes the paper too.
export const viewport: Viewport = { themeColor: "#EAE2D4" };

// Both diagrams: the mark's own inks on its own paper. Ink lines and boxes,
// brown for what moves and for the labels that ride the arrows.
function DiagramArrow({ id }: { id: string }) {
  return (
    <defs>
      <marker
        id={id}
        viewBox="0 0 10 10"
        refX="9"
        refY="5"
        markerWidth="7"
        markerHeight="7"
        orient="auto-start-reverse"
      >
        <path d="M0,0 L10,5 L0,10 z" fill="#965C18" />
      </marker>
    </defs>
  );
}

function HowWorkMoves() {
  return (
    <svg className="diag" viewBox="0 0 1000 300" role="img" aria-labelledby="dz-move-t dz-move-d">
      <title id="dz-move-t">How work moves between the machines of an account</title>
      <desc id="dz-move-d">
        You prompt Arzak, this machine&apos;s agent. Where the other machine&apos;s switch is
        on, it hands the task through the account server — which relays and never reads — to
        that machine&apos;s Arzak, and the answer lands back in your chat.
      </desc>
      <DiagramArrow id="dz-move-arr" />
      {/* the relay strip: the one thing the server is */}
      <rect x="20" y="206" width="960" height="34" rx="8" fill="none" stroke="#965C18" strokeWidth="1" strokeDasharray="6 5" />
      <text x="500" y="228" textAnchor="middle" fontSize="11" className="lbl">
        the account server — relays the task, never reads it
      </text>
      {/* you */}
      <rect x="20" y="70" width="150" height="64" rx="10" fill="none" stroke="#1A292E" strokeWidth="1.5" />
      <text x="95" y="97" textAnchor="middle" fontSize="13">You</text>
      <text x="95" y="116" textAnchor="middle" fontSize="12" className="lbl">at this machine</text>
      {/* arzak here */}
      <rect x="290" y="56" width="220" height="92" rx="10" fill="none" stroke="#1A292E" strokeWidth="1.5" />
      <text x="400" y="92" textAnchor="middle" fontSize="13">Arzak</text>
      <text x="400" y="111" textAnchor="middle" fontSize="11" className="lbl">this machine&apos;s agent</text>
      {/* arzak there */}
      <rect x="640" y="56" width="220" height="92" rx="10" fill="none" stroke="#1A292E" strokeWidth="1.5" />
      <text x="750" y="92" textAnchor="middle" fontSize="13">Arzak</text>
      <text x="750" y="111" textAnchor="middle" fontSize="11" className="lbl">another machine&apos;s agent</text>
      {/* you prompt */}
      <line x1="170" y1="102" x2="283" y2="102" stroke="#965C18" strokeWidth="1.5" markerEnd="url(#dz-move-arr)" />
      {/* the task rides the relay strip to the other machine */}
      <path d="M400 148 L400 206 L640 206 L640 148" fill="none" stroke="#965C18" strokeWidth="1.5" markerEnd="url(#dz-move-arr)" />
      {/* the answer rides it back */}
      <path d="M710 148 L710 196 L470 196 L470 148" fill="none" stroke="#965C18" strokeWidth="1" strokeDasharray="6 5" markerEnd="url(#dz-move-arr)" />
      <text x="590" y="190" textAnchor="middle" fontSize="12" className="lbl">the answer returns to your chat</text>
    </svg>
  );
}

function TheUpdateVerified() {
  return (
    <svg className="diag" viewBox="0 0 1000 170" role="img" aria-labelledby="dz-upd-t dz-upd-d">
      <title id="dz-upd-t">The update, verified end to end</title>
      <desc id="dz-upd-d">
        The app reads the manifest, downloads the installer, checks its size and SHA-256 —
        anything else is deleted — stages it, and installs only on your press.
      </desc>
      <DiagramArrow id="dz-upd-arr" />
      <rect x="20" y="30" width="160" height="76" rx="10" fill="none" stroke="#1A292E" strokeWidth="1.5" />
      <text x="100" y="62" textAnchor="middle" fontSize="13">latest.json</text>
      <text x="100" y="80" textAnchor="middle" fontSize="11" className="lbl">version · size · SHA-256</text>
      <rect x="225" y="30" width="160" height="76" rx="10" fill="none" stroke="#1A292E" strokeWidth="1.5" />
      <text x="305" y="62" textAnchor="middle" fontSize="13">download</text>
      <text x="305" y="80" textAnchor="middle" fontSize="11" className="lbl">resumable, counted</text>
      <rect x="430" y="30" width="160" height="76" rx="10" fill="none" stroke="#1A292E" strokeWidth="1.5" />
      <text x="510" y="62" textAnchor="middle" fontSize="13">verify</text>
      <text x="510" y="80" textAnchor="middle" fontSize="11" className="lbl">size + SHA-256 — else deleted</text>
      <rect x="635" y="30" width="160" height="76" rx="10" fill="none" stroke="#1A292E" strokeWidth="1.5" />
      <text x="715" y="62" textAnchor="middle" fontSize="13">staged</text>
      <text x="715" y="80" textAnchor="middle" fontSize="11" className="lbl">re-verified at install</text>
      <rect x="840" y="30" width="140" height="76" rx="10" fill="none" stroke="#965C18" strokeWidth="1.5" />
      <text x="910" y="62" textAnchor="middle" fontSize="13">your press</text>
      <text x="910" y="80" textAnchor="middle" fontSize="11" className="lbl">install &amp; reopen</text>
      <line x1="180" y1="68" x2="220" y2="68" stroke="#965C18" strokeWidth="1.5" markerEnd="url(#dz-upd-arr)" />
      <line x1="385" y1="68" x2="425" y2="68" stroke="#965C18" strokeWidth="1.5" markerEnd="url(#dz-upd-arr)" />
      <line x1="590" y1="68" x2="630" y2="68" stroke="#965C18" strokeWidth="1.5" markerEnd="url(#dz-upd-arr)" />
      <line x1="795" y1="68" x2="835" y2="68" stroke="#965C18" strokeWidth="1.5" markerEnd="url(#dz-upd-arr)" />
    </svg>
  );
}

export default function Home() {
  return (
    <main className="dz">
      <a className="skip" href="#content">Skip to content</a>

      <div className="top">
        <div className="wrap">
          <nav aria-label="Site">
            <span className="brand">
              {/* The drawing only (object-fit crops the empty paper around
                  it): the page is the art's paper now, so the margins were
                  doing nothing but shrinking it. */}
              <img
                src="/mark.png"
                alt=""
                width="64"
                height="22"
                style={{ objectFit: "cover", objectPosition: "50% 46%", verticalAlign: "-5px", marginRight: "0.6rem" }}
              />
              DEEPARZAK
            </span>
            <span className="spacer" />
            <a className="navlink" href="https://github.com/ex4n1m0/remote.deepflux.space">source</a>
            <a className="btn" href="#how">Get started</a>
          </nav>
        </div>
      </div>

      <div className="wrap" id="content" tabIndex={-1}>
        <div className="hero-band">
          <img
            className="mark"
            src="/mark.png"
            alt="Deeparzak — a small rider holding the lines of a whole fleet of great beasts, from the one he rides to the ones already airborne"
            width="391"
            height="220"
            style={{ display: "block", margin: "1.4rem auto 0" }}
          />
          <h1 style={{ marginTop: "1.2rem" }}>One agent. Every machine you own.</h1>
          <p>
            Deeparzak puts an assistant on each machine of your account. Talk
            to the one where you are — it hands tasks to the others, and they
            answer through a chat the server never sees.
          </p>
          <div className="cta-row">
            <a className="btn" href={manifest.url}>
              Download for Windows
            </a>
            <a className="btn ghost" href="#how">
              How it works
            </a>
            <a className="btn ghost" href="https://github.com/ex4n1m0/remote.deepflux.space">
              Read the source
            </a>
          </div>
          <p className="note" style={{ margin: "0.8rem auto 0" }}>
            Version {manifest.version} · {(Math.round(manifest.size_bytes / 104_857.6) / 10).toFixed(1)} MB · 64-bit
            Windows
          </p>
          <LiveCounts />
        </div>

        <section id="window" aria-labelledby="window-heading" style={{ marginTop: "2.2rem" }}>
          <h2 id="window-heading">The window</h2>
          <p className="note" style={{ margin: "0.3rem 0 1rem" }}>
            A rail of this account&apos;s machines, the people&apos;s chat, and the
            agent you talk to. The divider between the last two is yours to drag.
          </p>
          <div className="shots">
            <figure className="shot">
              <img src="/ui/chat.png" alt="The Deeparzak window in its light theme: the machine rail on the left, the Only Humans Chat pane in the middle with two sample messages, and the Arzak pane on the right" width="1300" height="860" />
              <figcaption>
                <b>Only Humans Chat</b> — one room for the account, end-to-end
                encrypted between the people on its machines. The server
                relays; it cannot read it.
              </figcaption>
            </figure>
            <figure className="shot">
              <img src="/ui/delegate.png" alt="A machine picked from the rail: its name and online status in the middle pane, with a field to tell that machine's agent what to do" width="1300" height="860" />
              <figcaption>
                <b>A machine picked from the rail.</b> Tell that machine&apos;s
                agent what to do — only where its switch is on — and the answer
                lands in the same pane.
              </figcaption>
            </figure>
            <figure className="shot">
              <img src="/ui/theme.png" alt="The Config menu open over the window, offering Settings, Advanced, and the Dark theme and Light theme choices with Light theme selected" width="1300" height="860" />
              <figcaption>
                <b>Two looks, one menu.</b> The light one wears the site&apos;s
                own palette; the dark one is a click away.
              </figcaption>
            </figure>
          </div>
          <p className="note" style={{ margin: "0.7rem 0 0" }}>
            The shots are the real window; the chat lines and machine names in
            them are sample data.
          </p>
        </section>

        <section id="how" aria-labelledby="how-heading" style={{ marginTop: "2.2rem" }}>
          <h2 id="how-heading">How it works</h2>
          <p className="note" style={{ margin: "0.3rem 0 1rem" }}>
            Hover a step — or tap it — to see its details.
          </p>
          <div className="steps">
            <div className="step" tabIndex={0}>
              <span className="n">STEP 1</span>
              <h3>Install on each machine</h3>
              <p>
                Download it from this page and run it on every machine you
                want in the fleet. Each install updates itself from this
                site.
              </p>
            </div>
            <div className="step" tabIndex={0}>
              <span className="n">STEP 2</span>
              <h3>Sign in once per machine</h3>
              <p>
                Create your account on the app&apos;s first screen. Every
                machine that signs in with it appears in your list — no
                pairing codes, no room words.
              </p>
            </div>
            <div className="step" tabIndex={0}>
              <span className="n">STEP 3</span>
              <h3>Ask — and let it delegate</h3>
              <p>
                Type to the assistant where you are. It can hand a task to
                another machine&apos;s agent when you&apos;ve turned that
                machine&apos;s <b>Agent Listens</b> switch on — off by
                default, yours to flip.
              </p>
            </div>
          </div>
        </section>

        <section id="moves" aria-labelledby="moves-heading" style={{ marginTop: "2.2rem" }}>
          <h2 id="moves-heading">How work moves</h2>
          <p className="note" style={{ margin: "0.3rem 0 0" }}>
            You prompt the agent on the machine you are at. It can hand a task
            to another machine&apos;s agent — only where that machine&apos;s
            person allows it — and the answer comes back to your window.
          </p>
          <HowWorkMoves />
        </section>

        <section id="update" aria-labelledby="update-heading" style={{ marginTop: "2.2rem" }}>
          <h2 id="update-heading">The update, verified</h2>
          <p className="note" style={{ margin: "0.3rem 0 0" }}>
            Every install checks this site on its own. One manifest names the
            version, the size and the SHA-256 of the installer — the same
            manifest this page&apos;s button reads — and only your press
            installs it.
          </p>
          <TheUpdateVerified />
        </section>

        <div className="rule" style={{ margin: "2.2rem 0 0" }}>
          <b>What the site holds, and what it never sees.</b>
          <ul>
            <li>One model, the site&apos;s key — you never paste an API key, and each account has a daily cap.</li>
            <li>The machine-to-machine chat is end-to-end encrypted: the server relays it, it cannot read it.</li>
            <li>A machine takes a task only while its person allows it — the Agent Listens switch on the sending side, and each machine&apos;s own consent underneath.</li>
          </ul>
        </div>

        <section id="facts" aria-labelledby="facts-heading" style={{ marginTop: "2.2rem" }}>
          <h2 id="facts-heading">Technical details</h2>
          <div className="tblcard" style={{ marginTop: "0.9rem" }}>
            <table>
              <tbody>
                <tr>
                  <td>the agent</td>
                  <td>Sixty-nine tools — shell, files, programs, windows, the clipboard, the web, system controls. Every call runs on that machine; the model reaches it through the account server, never the other way.</td>
                </tr>
                <tr>
                  <td>the stop key</td>
                  <td>Press Escape three times to stop the agent mid-task.</td>
                </tr>
                <tr>
                  <td>the model</td>
                  <td>One model behind the site — you never paste an API key, and each account has a daily cap.</td>
                </tr>
                <tr>
                  <td>the update</td>
                  <td>Checked automatically, downloaded and verified — exact size and SHA-256 — and installed only on your press. A failed check tries again later; nothing is ever half-installed.</td>
                </tr>
                <tr>
                  <td>the chat</td>
                  <td>One room per account, humans only, end-to-end encrypted between the machines.</td>
                </tr>
                <tr>
                  <td>the machines</td>
                  <td>A rail box is a name and an on/off switch. A switch is this window&apos;s agent&apos;s scope only — it binds no other machine.</td>
                </tr>
                <tr>
                  <td>the account</td>
                  <td>A strong-password rule at sign-up. The password is the only key to the fleet — the site stores its hash, never the word.</td>
                </tr>
                <tr>
                  <td>the app</td>
                  <td>64-bit Windows, one {(Math.round(manifest.size_bytes / 104_857.6) / 10).toFixed(1)} MB installer, no account data leaves a machine except what the chat and the account server carry.</td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        <p className="note" style={{ margin: "2.2rem 0 2rem" }}>
          remote.deepflux.space ·{" "}
          <a className="navlink" href="https://github.com/ex4n1m0/remote.deepflux.space">
            the app&apos;s and the site&apos;s source is on GitHub
          </a>
        </p>
      </div>
    </main>
  );
}
