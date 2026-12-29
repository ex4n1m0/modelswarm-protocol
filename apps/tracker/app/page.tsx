// Deeparzak landing (ADR-020, 2026-12-19) — minimal since ADR-054
// (2026-12-30), on the owner's word: "a super simple landing page" that
// says the name and three short lines, and carries three buttons. ALL the
// information lives on sub-pages now: the technical details page
// (/details, behind "Technical Details"), the browser client (/remote,
// behind "Online Sign-In"), and the installer itself (behind "Download for
// Windows"). The copy contract — honest tense, no engine or model-format
// names, no fake status, the download read from public/latest.json — moved
// with the content to /details; this page keeps only the product's own
// words, which cannot drift.
//
// The page wears its colors — the `.dz` scope in globals.css — from the
// owner's first mark (2026-12-19): one small rider holding the lines of a
// whole fleet of great beasts; the mark above the name is the same rider
// (public/mark-small.png, the owner's own second drawing, rebuilt flat on
// the page's exact paper #EAE2D4 on 2026-12-22). The name wears the
// display face the pages share (Young Serif, app/fonts/OFL-YoungSerif.txt).
//
// The four lines are the owner's own words of 2026-12-30, in their order:
// the name, what it is ("Remote Control"), what it spans ("One to Many"),
// and how ("by AI Agent"). The three buttons follow in the owner's order:
// Technical Details, Download for Windows, Online Sign-In — the download
// is the one action, so it wears the page's primary.
//
// No script runs on this page and no request is sent from it: the buttons
// are plain anchors, the page keeps nothing and sends nothing (the
// handoff test pins that). The landing therefore carries no
// Content-Security-Policy of its own — the box that once moved the page to
// /remote in the same document is gone (ADR-054; /remote keeps its own
// policy, in next.config.mjs).

import type { Metadata, Viewport } from "next";
import localFont from "next/font/local";
import manifest from "../public/latest.json";
import { DESCRIPTION, SITE_NAME, SITE_URL, TITLE } from "./site";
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

export default function Home() {
  return (
    <main className={"dz " + display.variable + " " + styles.minimal}>
      {/* The rider in the straw hat, from the owner's drawing: the same
          crop at 1x, 2x and 3x, on the page's paper. */}
      <img
        className={styles.minimalMark}
        src="/mark-small.png"
        srcSet="/mark-small.png 1x, /mark-small-2x.png 2x, /mark-small-3x.png 3x"
        alt=""
        width={78}
        height={78}
      />
      <h1 className={styles.minimalName}>Deeparzak</h1>
      <p className={styles.minimalWhat}>Remote Control</p>
      <p className={styles.minimalSpan}>One to Many</p>
      <p className={styles.minimalHow}>by AI Agent</p>
      <div className={styles.minimalActions}>
        <a className={styles.minimalGhost} href="/details">
          Technical Details
        </a>
        <a className={styles.primary} href={manifest.url}>
          Download for Windows
        </a>
        <a className={styles.minimalGhost} href="/remote">
          Online Sign-In
        </a>
      </div>
      <footer className={styles.minimalFooter}>remote.deepflux.space</footer>
    </main>
  );
}
