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
export const TITLE = "Deeparzak — remote support for all your computers, by agent";
export const DESCRIPTION =
  "Control every computer you look after from one place: say what needs doing, " +
  "and the agent on that machine works its keyboard, mouse and apps — no remote " +
  "screen to drive. 64-bit Windows.";
