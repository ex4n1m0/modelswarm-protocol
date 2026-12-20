// The site's one address, and how it names itself. The root layout's
// metadata reads it — and so does the landing's share picture (app/page.tsx):
// a page's `openGraph` REPLACES the layout's in Next 15 rather than merging
// into it, so the landing must say the address and the name again. One
// source for both.

// ADR-020 (Deeparzak, 2026-12-19): the tracker project is the product's one
// address — this site and the account API under remote.deepflux.space (the
// domain the owner kept; modelswarm.deepflux.space stays as the same
// project's other alias).
export const SITE_URL = "https://remote.deepflux.space";
export const SITE_NAME = "Deeparzak";
export const TITLE = "Deeparzak — one agent on every machine you own";
export const DESCRIPTION =
  "An assistant on each machine of your account: talk to the one where you are, " +
  "and it hands tasks to the others over an end-to-end chat the server never sees. " +
  "One model, no API key to paste.";
