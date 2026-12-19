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

import type { Viewport } from "next";
import manifest from "../public/latest.json";

// A phone's browser bar takes the paper too.
export const viewport: Viewport = { themeColor: "#EAE2D4" };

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
        </div>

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

        <div className="rule" style={{ margin: "2.2rem 0 0" }}>
          <b>What the site holds, and what it never sees.</b>
          <ul>
            <li>One model, the site&apos;s key — you never paste an API key, and each account has a daily cap.</li>
            <li>The machine-to-machine chat is end-to-end encrypted: the server relays it, it cannot read it.</li>
            <li>A machine takes a task only while its person allows it — the Agent Listens switch on the sending side, and each machine&apos;s own consent underneath.</li>
          </ul>
        </div>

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
