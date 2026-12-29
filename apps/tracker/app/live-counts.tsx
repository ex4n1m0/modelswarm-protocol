"use client";
// The live counters (owner directive 2026-12-20; on the technical details
// page since ADR-054): real numbers from /api/v1/stats — every download
// through the counted route (a site click or the app's own update) and the
// account count. Nothing renders until an answer arrives, so the page never
// claims a number it could not read; a failed fetch leaves the line
// quietly absent.

import { useEffect, useState } from "react";
import styles from "./landing.module.css";

export function LiveCounts() {
  const [counts, setCounts] = useState<{ downloadsTotal: number; accounts: number } | null>(null);
  useEffect(() => {
    let alive = true;
    fetch("/api/v1/stats")
      .then((r) => (r.ok ? r.json() : null))
      .then((body: { downloadsTotal?: unknown; accounts?: unknown } | null) => {
        if (
          alive &&
          body &&
          typeof body.downloadsTotal === "number" &&
          typeof body.accounts === "number"
        ) {
          setCounts({ downloadsTotal: body.downloadsTotal, accounts: body.accounts });
        }
      })
      .catch(() => {
        /* the line simply stays absent */
      });
    return () => {
      alive = false;
    };
  }, []);
  if (!counts) return null;
  return (
    <p className={styles.counts}>
      <b>{counts.downloadsTotal.toLocaleString("en-US")}</b> download{counts.downloadsTotal === 1 ? "" : "s"} to
      date (site clicks and in-app updates){"\u00A0"}·{" "}
      <b>{counts.accounts.toLocaleString("en-US")}</b> account{counts.accounts === 1 ? "" : "s"}
    </p>
  );
}
