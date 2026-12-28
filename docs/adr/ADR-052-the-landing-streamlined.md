# ADR-052: The landing, streamlined — the account first, and each fact said once

Status: **Live** since 2026-12-28 12:21 UTC, as site release `eee305d-1`
(the release record is at the end). Ordered by the owner that day:
"streamline the deeparzak website design, make it simpler and more
function focused, make it bolder that an account is needed and the
benefits, sharper and direct, less words to say more, do your best to
simplify while keep meaning, deploy i will check it online".

## Context

The landing (`apps/tracker/app/page.tsx`) had grown by accretion: a
redesign on 2026-12-22, the account note the same day, the browser client's
sentences on 2026-12-27, the sign-in box (ADR-049). On 2026-12-28 it was
1,758 words — 1,406 of them visible, 352 in the table folded behind one
press — with 184 words in the first screen, where the account, the one
thing a visitor must have, was a small grey paragraph under a thin rule.
Under the window band came six sections, and the same facts were said
again and again: how the people's chat is sealed, five times; that every
machine takes tasks from the others, four. At 1440px wide the page was
7,038px tall.

## What the reading research says

Nielsen Norman Group, "How Little Do Users Read?" (read 2026-12-28):
"users have time to read at most 28% of the words during an average visit;
20% is more likely"; "users read half the information only on those pages
with 111 words or less"; "when you add verbiage to a page, you can assume
that customers will read 18% of it"; and a visitor spends "only 4.4 seconds
more for each additional 100 words".

Three live product landings, read the same day for their first screen and
nearest blurbs: Raycast about 54 words, Linear 36, Tailscale 88 — each a
headline, one sentence, buttons, then labels of one to five words over a
line of three to eight.

So the first screen cannot hold everything; what it holds must be the two
things a visitor needs first — what the product is, and the account — and
everything after it gets one statement per fact.

## Decision

**The first screen is two things side by side.** On the paper: the title
in the owner's wording ("Remote Control" over "by AI agent"), the owner's
own sentence about the product kept word for word up to its dash, one line
for the part after it ("Ask from any of them — or from this browser."), the
Download button, and the top of the real window with its three panes named.
On the ink, at the right: the account — "Account required", "One account.
Every computer you own.", three lines on what it gives (one sign-in, any
browser, private), and the sign-in box (ADR-049), unchanged in what it
does. Below it, four sections instead of six: *Ask here. It acts there.*,
*Three steps. No pairing codes.*, *The Commander.*, *What to know.*; then
the technical table, one press away; then the drawing, as before.

On a phone the columns stack and the account comes directly under the way
in: its eyebrow and title are in the first screen at 390 × 844.

Gone: *Light or dark.* (a row of the table now: the Config menu holds the
two themes) and the lanes of *How a task moves* (the three crops say it).
The two dark-theme shots (`public/ui/dark*.png`) went with the section.

**The owner's sentence.** Its first part, word for word; the clause after
the dash ("from any of them, starting with the one you're sitting at") is
said in ten words under it. The page's search description (`app/site.ts`)
keeps the whole sentence.

## What the page says, and may not say

The rules of 2026-12-22 stand (the site reads the conversation with the
agent; only the people's chat, the tasks and the Commander's files are
sealed; the site keeps a hash of the password; "relays without reading",
never "cannot read"). Two of them are pinned by `tests/landing.test.ts`
since this change: the page never says "cannot read", and never "end-to-end
encrypted".

An independent fact check of every visible sentence against the code (a
read-only reviewer, before the deploy) found no sentence calling private
what the site can read, and three overclaims — two of them older than this
change, one of them mine:

- **The files are sealed between machines only.** The browser client
  derives the account key, so it is party to the people's chat and to the
  tasks it asks; it has no Commander and is never a party to a file
  (`app/remote/page.tsx`: "no files, no screen, no Commander"). The account
  panel had made the browser a party to the files. Now: "Your Only Humans
  Chat and tasks are sealed between your machines and a browser signed in
  on the site, files between your machines — the site relays all three
  without reading."
- **The Commander's delete.** "It goes to the Recycle Bin" was said without
  condition; on a drive whose Recycle Bin is off the delete goes ahead for
  good and the question says so (the owner's ruling of 2026-12-22, the
  app's ADR-025). Said in both places now.
- **"Open source".** The repository is public and carries no licence
  (no LICENSE file and no `license` field in either repository on
  2026-12-28); public source is not open source. The link says "source on
  GitHub", as the footer always did. If a licence is added, the two words
  can return.

And three honest limits the old page had and the first draft had dropped,
put back: no account data leaves a machine except what the chat and the
account server carry (the table's first row); a task for a machine that is
offline waits in the server's mailbox for a day (the second moment's line,
and the table); a transfer also resumes after a pause by the person (the
Commander's points).

Left as it was, and noted: "The Stop button works from every chat window in
the app" — the app's pane for a browser has no Stop, because a browser runs
no ask a computer could stop (ADR-032).

## How it was checked

- **Gates** on the final tree: `tsc --noEmit` clean; the whole suite with
  the throwaway local Postgres, 981 passed and 1 skipped (the skipped one
  is older than this work: `tests/hub-store-wire.test.ts`); `next build`
  clean. `tests/landing.test.ts` was re-pinned to the new structure: the
  invariants it always held (every class declared, every token defined, one
  `h1`, three download links from the manifest, every picture present with
  its denser copies in proportion, the share picture) and the new ones
  (the account said before any other section, three benefits, no "cannot
  read", no "open source", the Commander's delete in true words, the
  owner's sentence).
- **Looked at, as a device lays it out.** The production build served
  locally and captured through the DevTools protocol's device metrics — a
  desktop browser window cannot go below about 500px, so a "390px" window
  is a crop, not a phone — at 2560, 1920, 1440, 1366, 1024, 901, 768, 390
  and 360: no sideways overflow anywhere; the first screen's text starts
  where the header's brand does at every width (read from the page's own
  positions: 144, 107, 24, 24, 384 and 704px at 1440, 1366, 1024, 901,
  1920 and 2560).
- **The design audit** (the design skill's in-page audit, run through the
  DevTools protocol because its runner needs Playwright) at 1440, 1024, 768
  and 390: no must-fix at any width, where the page before had three text
  collisions at 1024 and 1440 (the brown "by AI agent" under the header's
  links) and a "wall of text" advisory for the account note. One advisory
  stands at 1024 and 1440: the first screen's word count — it is the
  account panel, which the owner asked to make bolder. The audit's
  left-edge advisory was what exposed the first screen standing at the
  page's margin instead of under the brand.
- **Contrast**, computed for every pair the page uses: paper on ink 11.7:1,
  the muted paper on ink 8.9:1, ink on paper 11.7:1, the brown text on
  paper 5.4:1, the secondary ink on paper 6.2:1, the key on its tint
  13.2:1; the ochre (4.25:1 on the paper) is used for lines only.
- **The sign-in hand, in a real browser**, on the local build: a name that
  has no account typed into the box moves the page to `/remote` in the same
  document (a marker left on the landing was still there), where
  `/remote`'s own form says "invalid user name or password"; the password
  is in no address and in no request's URL; no cookie. What `/remote` keeps
  in local storage is its chat identity's seed (`msw.remote.chat-identity.v1`,
  as before), never the password.

## Numbers, before and after

| | 2026-12-27 (release `d56ec6a-1`) | this change |
| --- | --- | --- |
| words, the whole page | 1,758 | 1,233 |
| words, visible (the table folded) | 1,406 | 825 |
| words in the first screen | 299: 184 of pitch and account note, 101 around the window | 245: 63 of pitch, 116 of account panel, 52 around the window |
| the account | 116 words as a note under a rule | 116 words as a panel: required, what it gives, the way in |
| sections under the first screen | 6, plus the window band | 4 |
| page height at 1440 wide | 7,038px | 4,850px |
| page height at 390 wide | 9,023px | 6,959px |

(Counted from the served HTML with the scripts and styles out; the folded
table is 408 words now against 352, because it took the three limits back
and the themes.)

## Found on the way, not touched

- **The account page still has a pairing-code form.** `/account` offers
  "Add a machine" with an eight-character pairing code, backed by
  `app/api/v1/account/devices/approve/route.ts` — while the app retired the
  pairing-code join (the landing says "no pairing codes", truly of the
  app). A visitor who opens the page meets a dead end. The owner's to
  retire.
- **`public/hero.png`** (2 MB) is the ModelSwarm landing's artwork; nothing
  serves it since 2026-12-19, and every release tarball carries it.
- **Website sign-up is closed** on the live site (`ACCOUNT_SIGNUP_OPEN` not
  set — ADR-048), and the app's first screen calls the same gated route: a
  new visitor cannot create the account the page says is required, until
  the owner opens it. Left as it was; the owner's decision.

## Traps, each written where it belongs

- **A percentage padding on a grid item is a percentage of its column**,
  not of the page: the first screen's text stood at the page's margin,
  120px left of the brand, through three rounds of looking at screenshots
  without seeing it. The padding belongs on the row itself.
- **A percentage of a capped, centered element is a percentage of its
  parent**: at 2560px the row is capped and centered, and the same formula
  was off by the margin. `min(100%, <the cap>)` inside the formula fixes
  it.
- **A desktop browser window has a minimum width** (about 500px here): a
  "390px" capture is a crop of a wider layout. Emulate the device
  (`Emulation.setDeviceMetricsOverride`) or the phone is never seen.
- **A capture taken after a smooth scroll is still scrolling**: the page
  has `scroll-behavior: smooth`, and `scrollTo({ behavior: "instant" })` did
  not stop it — the first captures were 61–74px down. Set the scroll
  behavior to `auto` on the element before scrolling.
- **The brand and the Download button missed sharing a phone's header row
  by one pixel** (351px needed, 350px there at 390px wide), and the button
  took a row of its own — on the page before too.
- **The design skill's audit runner needs Playwright**, which this machine
  does not have; its in-page script (`audit-page.js`) is one expression and
  runs through the DevTools protocol with the same preparation (a seeded
  `Math.random`, the DOM quiet, a scroll through, animations finished).
- **A shell-quoted `node -e` with a regex in it is a trap** (twice): put the
  script in a file.

## Undo

The release before this one is kept on the VM; the README's "Back one
release" puts it back. The commit reverts whole.

## Release record (2026-12-28)

**Commits.** `9caf99e` (the landing) and `eee305d` (the code review's fixes:
the skip link's target gets the sticky header's offset; `.say` drops the
shared section rule's bottom padding; the ink panel's link rules carry two
classes so they no longer depend on stylesheet order; the test pins
"64-bit only" and the box before the window again) on `feat/browser-client`,
pushed to `feat/account-password-rule` of `ex4n1m0/modelswarm-protocol`.
`eee305d` is the release.

**The release.** `deploy-vm/site-release-pack.sh eee305d-1`: tree equals
the commit (0 files differ); build id `FhentNa3PAjiMhN3H5epm`; tarball
21,169,454 bytes, sha256 `db134c9f…6928`; uploaded with
`gcloud compute scp`, checksum compared on the VM. `vm-site-deploy.sh
eee305d-1` as root: dependencies already installed for the lock; migrations
skipped (0017–0019 already applied); landing on 127.0.0.1:3211 HTTP 200;
service active; releases kept **`27164c2-1`, `d56ec6a-1`, `eee305d-1`**
(rollback point: `d56ec6a-1` — not `27164c2-1` as the Undo line above
could suggest); disk 2.1G free, memory 467 MB available.

**Read back from outside** — `verify-site-landing-052.sh`, 100 OK, 0 FAIL:
one policy header on `/` equal to `/remote`'s own text; `/account` and
`/account/login` carry none; one form `method="dialog"` with the fields and
the new words; one `href="/remote"`; both pages' build id equals the
build's; 14 scripts served, both pages' scripts carry the hand, the
landing's scripts say "Sign in to your account"; the new strings present
and the old ones gone ("cannot read", "end-to-end encrypted", "Light or
dark.", "Straight answers", "How a task moves", "open source"); two
"a browser signed in on the site", two "for good: the question says
which"; four nav anchors; three download links from the manifest; the
pictures served; `latest.json` unchanged (0.22.1); both installers whole by
HEAD; the counted route answers 302 to a HEAD; the account routes 401; one
refused sign-in with a name that has no account (401 `invalid_credentials`,
no cookie).

**The sign-in hand, in a real browser on the live site**, a name that has
no account: the box read "Sign in to your account", typed the name and a
password, submitted — the page reached `/remote` in the SAME document (a
marker left on the landing was still there) where `/remote`'s own form
said "invalid user name or password"; the password appeared in no address
and no request URL; no cookie; the only requests were the `/remote` RSC
fetch and `POST /api/v1/account/login`.

**The counter.** `downloadsTotal` read 96 after the release; earlier that
day it read 94. The two were real downloads by others — GETs to
`/api/download/Deeparzak-0.22.1-x64-setup.exe` at 11:12 and 11:15 UTC from
two other addresses (an Android browser and a Windows one, before the
deploy), seen in the VM's access log. The checks made only HEAD requests
(12:21:58–59 UTC, from this machine) and counted nothing; nothing was taken
out of the counter.

**Still the owner's**, found but not touched: the `/account` page's
pairing-code form (a dead end; the app retired pairing codes); website
sign-up closed (`ACCOUNT_SIGNUP_OPEN` not set), which makes "Create your
account on the app's first screen" a dead end for a newcomer until opened;
`public/hero.png` (2 MB, unused since 2026-12-19) travelling in every
tarball; a licence for the repositories, if "open source" is to be said
again.
