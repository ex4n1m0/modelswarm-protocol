"use client";
// The header's section links, marking the section being read. The links
// are plain anchors (they work with scripting off); this only adds
// aria-current to the last section whose top has passed a third of the way
// down the viewport, so the marker never costs a relayout.

import { useEffect, useRef } from "react";
import styles from "./landing.module.css";

const SECTIONS: Array<[string, string]> = [
  ["#window", "The window"],
  ["#how", "How it works"],
  ["#holds", "What the site holds"],
  ["#facts", "Technical details"],
];

export function SectionNav({ source }: { source: string }) {
  const nav = useRef<HTMLElement>(null);

  useEffect(() => {
    const element = nav.current;
    if (!element) return;
    const links = SECTIONS.map(([href]) => ({
      anchor: element.querySelector<HTMLAnchorElement>('a[href="' + href + '"]'),
      target: document.getElementById(href.slice(1)),
    })).filter((link) => link.anchor && link.target);
    let frame = 0;
    const update = () => {
      frame = 0;
      const line = window.innerHeight / 3;
      let current: HTMLAnchorElement | null = null;
      for (const { anchor, target } of links) {
        if (anchor && target && target.getBoundingClientRect().top <= line) current = anchor;
      }
      for (const { anchor } of links) {
        if (!anchor) continue;
        if (anchor === current) anchor.setAttribute("aria-current", "true");
        else anchor.removeAttribute("aria-current");
      }
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    update();
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    return () => {
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      if (frame) cancelAnimationFrame(frame);
    };
  }, []);

  return (
    <nav ref={nav} className={styles.toc} aria-label="Sections">
      {SECTIONS.map(([href, label]) => (
        <a key={href} href={href}>
          {label}
        </a>
      ))}
      <a href={source}>Source</a>
    </nav>
  );
}
