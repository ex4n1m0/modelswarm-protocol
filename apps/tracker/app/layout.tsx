import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./globals.css";

// ADR-020 (Deeparzak, 2026-12-19): the tracker project is the product's one
// address — this site and the account API under remote.deepflux.space (the
// domain the owner kept; modelswarm.deepflux.space stays as the same
// project's other alias).
const SITE_URL = "https://remote.deepflux.space";
const TITLE = "Deeparzak — one agent on every machine you own";
const DESCRIPTION =
  "An assistant on each machine of your account: talk to the one where you are, " +
  "and it hands tasks to the others over an end-to-end chat the server never sees. " +
  "One model, no API key to paste.";

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: TITLE,
  description: DESCRIPTION,
  openGraph: {
    type: "website",
    url: SITE_URL,
    siteName: "Deeparzak",
    title: TITLE,
    description: DESCRIPTION,
  },
  twitter: {
    card: "summary",
    title: TITLE,
    description: DESCRIPTION,
  },
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
