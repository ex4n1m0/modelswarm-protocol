"use client";
// The sign-up seats line (owner directive 2026-12-28; on the technical
// details page since ADR-054): the real count from /api/v1/stats — how
// many of the first open accounts are left, and that after them sign-up is
// by invitation. Nothing renders until an answer arrives, so the page never
// claims a number it could not read; a failed fetch leaves the line quietly
// absent, and a closed sign-up leaves it out by the account server's own
// word (the numbers come from the same context the signup route enforces —
// ADR-053).

import { useEffect, useState } from "react";
import { seatsLine } from "@/lib/signup-seats";
import styles from "./landing.module.css";

export function SignupSeats() {
  const [line, setLine] = useState<{ lead: string; rest: string } | null>(null);
  useEffect(() => {
    let alive = true;
    fetch("/api/v1/stats")
      .then((r) => (r.ok ? r.json() : null))
      .then(
        (body: { signupOpen?: unknown; openSeatsLeft?: unknown; openSeatsTotal?: unknown } | null) => {
          if (
            alive &&
            body &&
            typeof body.signupOpen === "boolean" &&
            typeof body.openSeatsLeft === "number" &&
            typeof body.openSeatsTotal === "number"
          ) {
            setLine(seatsLine(body.signupOpen, body.openSeatsLeft, body.openSeatsTotal));
          }
        },
      )
      .catch(() => {
        /* the line simply stays absent */
      });
    return () => {
      alive = false;
    };
  }, []);
  if (!line) return null;
  return (
    <p className={styles.seats}>
      <b>{line.lead}</b> {line.rest}
    </p>
  );
}
