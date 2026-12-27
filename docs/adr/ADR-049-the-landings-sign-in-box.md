# ADR-049: The landing's sign-in box — where the password goes between the landing and the browser client

Status: **Live** since 2026-12-27 12:45 UTC, as site release `27164c2-1`
(the owner's VM; the record is at the end). Ordered by the owner that
day: "after deploying 0.22.0 also add the login user name and password
to the landing page of deeparzak".

## Context

The browser client (`/remote`, ADR-032) is the account's chats from any
browser. Its sign-in does two things: it opens the account's session on
the site (a cookie), and it **derives the account's room key from the
password in the page's own memory** — so that page must hold the
password, and by its standing rule nothing else ever does: "from the form
to the room's key, then wiped — never a storage, a cookie, a URL or a
log."

The landing had no way to sign in. It said, under its three steps, where
to go: "Sign in at remote.deepflux.space/remote". The owner asked for the
login itself on the landing. It was read as the sign-in form on the
landing, leading into the browser client — not the owner's own name and
password printed on a public page — and said so to them.

The site's rules that bear on this, each pinned by a test:

- no file under `lib/` or `app/` runs a timer but `/remote`'s page
  (`tests/meta.test.ts`);
- only `/remote` carried a Content-Security-Policy; the landing and the
  account pages carried none (`tests/browser-csp.test.ts`);
- the landing's test reads its source: every class declared, one link to
  `/remote` (`tests/landing.test.ts`).

## Decision

The landing gets a sign-in box that **collects and hands over, and does
nothing else**. The landing sends no request of its own with the password
(the move to `/remote` is the page's own), keeps none, runs no timer.
`/remote` signs in with what it is handed, by the same code as its own
form. And the landing carries the browser client's policy.

## How it works

- **The box** (`app/sign-in.tsx`, the landing's third client island, in
  the first screen under the account's note): a form with the user name
  and the password. On submit it reads the two fields from the form
  itself (a password manager may fill them before the page's script is
  up), leaves them in the document's memory, empties itself, says
  "working…" on a button that cannot be pressed again, and moves to
  `/remote` by a client-side navigation — the page changes, the document
  does not.
- **The hand** (`lib/browser/handoff.ts`): one place in the document's
  memory. Taken once, and only while fresh (30 s, judged when taken — no
  timer). One hand per document whoever bundles where: a symbol of the
  global registry, so the two pages' bundles share it. A hand too old is
  refused **and said to be refused**; nothing at all is said as nothing.
  The box forgets the hand when its document goes away (`pagehide`): a
  page kept in the browser's back-forward cache holds no password.
- **The taking** (`app/remote/page.tsx`): the form's sign-in is one
  function of two fields. When the page reaches its sign-in stage — with
  the one tab's lock on the chat identity held — it takes the hand, puts
  the name into its form, and signs in. The handed password never enters
  the page's state. A wrong name or a wrong password is said on that form,
  in the site's own words, with the name still filled in. A hand that
  arrives too late is said so, in one line, on an empty form. At every end
  the page does not come back from — blocked, or a sign-out the site did
  not confirm — the hand is forgotten: no form is shown again that could
  take it.
- **The form is `method="dialog"`**: with scripting off, a submitted form
  does nothing at all. A plain form would send its fields as a GET — the
  password in the page's address, and so in the web server's log. Under
  the form, a line for a browser with no script says scripting is needed.
- **The landing carries the browser client's policy** (`next.config.mjs`,
  the same text as `/remote`'s). Until this box every way into `/remote`
  was a fresh document load, so `/remote`'s "never framed" always held.
  The hand-off is the first way in that keeps the landing's document: the
  client's first moments run there, and a policy that was a header of
  `/remote` alone would not have been. The account pages are as before.

## Why not

- **A box that only opens the account's session**: the room's key derives
  from the password in the page that runs the chats, so the person would
  type the password twice.
- **The password in the address, a storage or a cookie, to cross the
  page**: each is a place the site has promised it never goes, and each
  outlives the moment (history, disk, logs).
- **The browser client rendered on the landing**: it would put the
  client's clocks, its lock and its key derivation on a public page, for
  one door fewer.
- **The server handing over the key**: the server holds no key; that is
  the design (ADR-029, ADR-032).
- **A framing header alone for the landing** (the smallest answer to the
  review's finding): it closes the framing and leaves the client's
  connections, object sources and form actions without their policy in
  the landing's document. The landing loads nothing third-party and uses
  no inline style, so the whole policy costs it nothing — seen in a real
  browser before it shipped.

## A review

An independent review of the first cut (2026-12-27) found no blocker. Its
one material finding: **the hand-off led around `/remote`'s "never
framed"** — a page that framed the landing (it sent no framing header)
could show the browser client inside that frame; the session cookie's
`SameSite=Lax` blunted it across sites, a same-site framing page could
still do it. Answered with the policy on the landing. Its smaller
findings, each closed: the password stayed in the hand when `/remote` was
blocked; the hand could be consumed with no sign-in to follow; a late
hand left an empty form with no word; the fields' rule was too faint
(under 3:1 on the paper); the button could be pressed again during the
move; the copy said "on" for "online" and read as if the machine list
needed a computer; fields a password manager filled before hydration
were not read; four test pins held less than their titles said.

## Verified

Commands, each with its own exit code, on the tree that shipped
(2026-12-27): `tsc --noEmit` 0; `vitest run` 0 with a real local Postgres
(980 passed, 1 skipped — the live-hub test, as before); `next build` 0.
New: `tests/browser-handoff.test.ts` — the hand taken once
and only while fresh, a late one refused and said so, one hand per
document; and, read off the two pages' source, that the box sends no
request of its own, keeps nothing, runs no timer, cannot turn a password
into an address without script, reads its fields from the form, and that
`/remote` signs in by one path, forgets the hand at every dead end, and
never puts a handed password into its state. `tests/browser-csp.test.ts`
pins the policy on `/remote` and on the landing, as one text.

**In a real browser**, against the production build run on this machine
with a private local database and an account made for the test (never in
production):

1. The landing, under its new policy, renders as before: its paper, its
   headings' own typeface, every image and stylesheet, its islands live.
   No violation of the policy was recorded in any run.
2. A wrong password: the button says "working…" and waits; the address
   becomes `/remote` in the **same document** (a marker left on the
   landing was still there); `/remote`'s form says "invalid user name or
   password" with the name filled in and the password empty.
3. A hand made 31 s late (the page's clock moved forward between the
   leaving and the taking): `/remote`'s form, empty, says "The sign-in did
   not arrive in time — type your password again."
4. The right password: the same document, "Reading the account…",
   "Registering this browser…", and the chats. The address holds no
   query; a script sees no cookie; the session storage is empty; the
   local storage holds one entry, the chat identity's seed, with neither
   the password nor the name in it.
5. Back returns to the landing with both fields empty; Forward shows
   `/remote`'s plain form — the hand was taken once and is gone.
6. On a phone's width the box stacks, one field per row.

**With no script at all** (two script-free pages served on this machine,
opened in the same browser): submitting a `method="dialog"` form outside
a dialog — by the button and by Enter — left the address exactly as it
was, with no query; the same form without that attribute put
`?username=someone&password=secret-word` in the address, which is what a
web server's access log records. The engine's own code says the same
(`HTMLFormElement::SubmitDialog` closes a parent dialog if there is one,
and otherwise returns).

**Not verified:** whether a browser's password manager autofills, or
offers to save, a `method="dialog"` form. The engine reports a submission
to the page's client whatever the form's method (its
`DispatchWillSendSubmitEvent` precedes the submit event); the rest is the
password manager's own. It needs a real Chrome with a saved password.
The move falling back to a whole new document, too (it should leave the
person at `/remote`'s form).

## Known limits

- The box checks nothing but that both fields are filled: the password
  rule is the server's, and it is the account's, not the box's.
- A wrong password is reported on the next page, not under the box.
- A move that falls back to a whole new document loses the hand: the
  person types the password again on `/remote`.
- A press before the page's script is up does nothing, by design: the
  person presses again.

## Back

One release: `ln -sfn /opt/deeparzak-site/releases/<previous>
/opt/deeparzak-site/current.new && mv -Tf /opt/deeparzak-site/current.new
/opt/deeparzak-site/current && systemctl restart deeparzak-site`.

## Open, for the owner

- A password manager in the box: to try in a real Chrome. If it does not
  offer the saved password there, the form's method is the suspect, and
  the answer is one line.
- A policy, or at least "never framed", for the account pages
  (`/account/*`), which have carried a password field with none for
  longer.
- The box's words: the owner rewrites the landing's copy themselves, as
  they have before.

## The release record

The site only — the app stays at 0.22.0. Commit `27164c2`, release
`27164c2-1` on the VM, live since 2026-12-27 12:45:56 UTC; the release
before it, `d2bb39d-1`, is the way back. The pack carried this machine's
own build (`FBoy2Wgi-R-9-NTGuUqtj`), made on the commit's tree: the pack
script found no file differing from the commit, and both pages served
carry that build id.

Read back from outside after the deploy (`verify-site-landing-box.sh`,
every line true): the landing carries one policy, `/remote`'s own text,
and the account pages still none; the landing has exactly one form, and
it is `method="dialog"`, with the two fields, their bounds and the line
for a browser without script; every script the two pages name is served,
and they carry the hand; `/remote` and its routes refuse no session as
before; one sign-in with a name that has no account was refused (401,
`invalid_credentials`, no cookie). The 0.22.0 checks
(`verify-site-022.sh`) read true again on the same deploy: the manifest,
the installer's whole download, the redirects, the retired installer
gone.

**In a real browser, on the live site** (2026-12-27, 12:50 UTC): the
landing shows the box; a made-up name and a throwaway password, Sign in —
the button said "working…" and could not be pressed again, the box
emptied itself, the address became `/remote` in the **same document** (a
marker left on the landing was still there), and `/remote`'s form said
"invalid user name or password" with the name filled in and the password
empty. No violation of the policy; no query in the address; no cookie
visible to a script; the session storage empty; the local storage one
key, the chat identity's. Back: the landing's box, both fields empty.
Forward: `/remote`'s plain, empty form — the hand was taken once and is
gone.

**Not verified on the live site:** a right password through this door (it
runs the same sign-in as `/remote`'s own form, which was tried on this
machine against the production build, with a private account), and a
browser ↔ computer exchange through it — the owner tests both.
