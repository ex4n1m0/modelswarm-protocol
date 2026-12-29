# ADR-054 — the landing goes minimal: four lines, three buttons, and a details page that carries everything else

**Status:** Live 2026-12-30 (release `a412b55-1`).

## Context

The owner's word of 2026-12-30: "a super simple landing page that just say
'DeepArzak' and below 'Remote Control' and below 'One to Many' and below
'by AI Agent' below will be 'Technical Details' Button, below will be
'Download for Windows' button, and below 'Online Sign-In' Button, so all
the information is on sub pages, not the landing page" — the same approach
as the OnlyHumans page they shaped the same day (one centered column, the
words, the buttons; everything else behind a link). The Deeparzak landing
had grown the other way since ADR-052: the first screen alone held the
title, the lede, the account panel with the sign-in box, the seats line
and the live counters, plus the window; four more sections followed.

## Decision

- **The landing (`/`)** is one centered column on the page's paper: the
  mark, the name **Deeparzak**, then the owner's three lines — **Remote
  Control**, **One to Many**, **by AI Agent** — then three buttons in the
  owner's order: **Technical Details** (`/details`, ghost), **Download for
  Windows** (the manifest's own url, the page's primary), **Online
  Sign-In** (`/remote`, ghost). No script, no island, no fetch, no form;
  a one-line footer with the address.
- **`/details`** carries everything the landing held: the product's
  sentence and the window, how a task moves, the three steps, the
  Commander, What to know, the Technical details table, the account
  section (the three benefits, the seats line, the live counts) and the
  wide mark at the end — the header keeps the section links and the way
  back. The copy contract (ADR-052) moved with the content.
- **The landing's sign-in box is retired** (`app/sign-in.tsx` deleted):
  "Online Sign-In" is a plain link, so the landing runs no script, keeps
  nothing and sends nothing — and the landing no longer needs
  `/remote`'s Content-Security-Policy (the box was the only reason it
  carried it, ADR-049): every way into /remote is a fresh document load
  under /remote's own header. The hand (`lib/browser/handoff.ts`) stays —
  /account's box still leaves it, /remote still takes it.
- The seats line and the live counters (ADR-053) sit on /details, in the
  account section; the landing itself claims no numbers.

## What was checked

- Full tracker suite 1008 passed / 1 skipped; `tsc --noEmit` clean;
  production build clean — the landing is 1.09 kB of first load (4.02 kB
  before), /details is static.
- Tests rewritten to the split: `tests/landing.test.ts` pins the four
  lines and three buttons (order, targets, the manifest-sourced download,
  one h1, one image) and that NO fact lives on the landing;
  `tests/details.test.ts` pins every moved sentence (the copy contract,
  the browser client's limits, the delete wording, the seven images, the
  account section with its islands) and that the sign-in box is gone;
  `tests/browser-csp.test.ts` pins that only /remote carries the policy;
  `tests/browser-handoff.test.ts` pins the plain link and that the landing
  sends nothing, keeps nothing and runs no timer, with the hand's own
  behaviour tests unchanged.
- Rendered the built pages in a real browser (see the release record).

## Limits

- The four lines are the owner's words verbatim, including "One to Many"
  (a new product phrase; nothing else of the site explains it yet).
- `public/ui/*` and the og-image are untouched; the og-image still shows
  the old landing's composition.
- The landing now has no skip link target beyond itself and no
  `/remote`-policy prelude: the sign-in hand from /account still moves
  pages, and /remote's policy covers its own first moments.

## Undo

The previous release is the rollback point (the content is unchanged —
this release only moves it); the deleted box is one `git revert` away,
and its CSS lives in `landing.module.css`'s history.

## Release record (2026-12-30)

- **Commits.** `a412b55` on `feat/browser-client`, pushed to
  `feat/account-password-rule` of `ex4n1m0/modelswarm-protocol` — the
  minimal landing, the new `app/details/page.tsx`, the retired box, the
  CSP change and the rewritten tests.
- **The release.** `deploy-vm/site-release-pack.sh a412b55-1`; tarball
  uploaded and checksummed; `vm-site-deploy.sh a412b55-1` as root:
  migrations skipped (already applied); landing on 127.0.0.1:3211 200;
  service active; the three newest releases kept. Live read-back: the
  landing answers with the four lines and three buttons and no
  Content-Security-Policy header; /remote keeps its policy; /details
  200. Rendered in a real browser at desktop and phone widths.
