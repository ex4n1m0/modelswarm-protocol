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
// The tab's title says what the page's own title says; the description is
// the owner's whole sentence about the product — the landing keeps its first
// part, word for word, up to the dash (2026-12-28) — then the platform, as
// the description said before.
export const TITLE = "Deeparzak — Remote Control, by AI agent";
export const DESCRIPTION =
  "Deeparzak puts an agent on every computer you own. Tell it what needs doing " +
  "and the agent on that machine takes over its keyboard, mouse and apps, does " +
  "the work, and reports back — from any of them, starting with the one you're " +
  "sitting at. 64-bit Windows.";
