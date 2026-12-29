"use client";
// The landing's world population counter (the owner's order of 2026-12-30):
// the real mid-year estimate from the World Bank's open data, shown moving
// at the pace its two latest annual figures imply. Nothing renders until an
// answer arrives, so the page never claims a number it could not read; a
// failed fetch says so in the owner's own words. The number alone is the
// API's: everything else of the answer is dropped by lib/world-population
// (the answer is untrusted data).

import { useEffect, useState } from "react";
import { WORLD_POPULATION_URL, worldRate } from "@/lib/world-population";
import styles from "./landing.module.css";

export function WorldPopulation() {
  const [number, setNumber] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setInterval> | null = null;
    const format = (n: number) => Math.floor(n).toLocaleString("en-US");
    fetch(WORLD_POPULATION_URL)
      .then((r) => (r.ok ? r.json() : null))
      .then((body: unknown) => {
        if (!alive) return;
        const answer = worldRate(body);
        if (answer === null) {
          setFailed(true);
          return;
        }
        if ("still" in answer) {
          setNumber(format(answer.still));
          return;
        }
        const tick = () => setNumber(format(answer.latest + (Date.now() - answer.startMs) * answer.perMs));
        tick();
        timer = setInterval(tick, 100);
      })
      .catch(() => {
        if (alive) setFailed(true);
      });
    return () => {
      alive = false;
      if (timer) clearInterval(timer);
    };
  }, []);
  if (failed) {
    return <p className={styles.population}>Could not load data</p>;
  }
  if (number === null) return null;
  return (
    <p className={styles.population}>
      World population right now: <b>{number}</b>
    </p>
  );
}
