# ADR-053: Accounts on the website — creating one (first ten open, then by invitation) and changing a password

Status: **Live** since 2026-12-28 13:05 UTC, as site release `e845c4a-1`
(the release record is at the end). The owner's decisions of 2026-12-28,
after the study `docs/research/website-signup-and-change-password-2026-12-28.md`:
"yes let's do 1 and 2, don't do option B. as for who can create accounts,
lets' make it open for the first 10 people, after that only by invite, each
person will have 10 invites, build this system on the website, if we don't
need to change the app is better."

## Context

Read in the code before building: sign-up existed (`POST
/api/v1/account/signup`, the `/account/login` create mode, the app's
AccountGate) but was closed by `ACCOUNT_SIGNUP_OPEN` unset on the VM and
linked from nowhere; no self-service password change existed (only the
admin reset, and `ADMIN_TOKEN` is not set on the VM); the landing offered
sign-in only and said "Create your account on the app's first screen".

The constraint that shapes a password change: every machine and the
browser derive the **account key** from the password (Argon2id over a salt
of the canonical user name — `swarm.rs account_key_for`,
`lib/browser/account-key.ts`), and the account's room (the machine group
and the Only Humans Chat) is stretched from that key (`room_id_for_word`,
`ACCOUNT_ROOM_WORD = "deeparzak"`). A new password is a new key and a new
room id for the same word: every computer signs in again and the room
starts fresh. The browser client also refuses a room whose last 8
characters are not the account's reported suffix (`roomMatchesSuffix`,
`ROOM_MISMATCH`), so stale keys are caught. **No app change is needed**:
machines meet an ended session on their next heartbeat (at most a minute)
and show their sign-in card.

## Decision

### 1. Who may create an account — the invitation policy (migration 0020)

- `ACCOUNT_SIGNUP_OPEN=1` stays the master switch on the VM (now set).
  While it is off nothing changes: 403 `signup_closed`.
- **Open seats.** The first `SIGNUP_OPEN_ACCOUNTS` (10) accounts may be
  created with no code. The count is every account in `account_users` —
  the owner's own is one of the ten. From the next one, `POST
  /api/v1/account/signup` without a code answers 403 `invite_required`
  ("sign-up is by invitation now — ask someone who has an account for an
  invite code"). A code that is unknown, already used or wrongly shaped
  answers 403 `invite_invalid`. A code offered while seats remain is still
  judged and taken (one answer for a bad code either way).
- **Ten single-use codes per account.** `ACCOUNT_INVITES_PER_USER` (10).
  Table `account_invites` (code `varchar(32)` primary key, `owner_user_id`,
  `created_at`, `used_at`, `used_by_user_id`, index on the owner). Codes
  are ten characters of `ABCDEFGHJKMNPQRSTUVWXYZ23456789` (I, L, O, 0, 1
  left out), drawn with rejection sampling from `node:crypto`
  (`lib/invites.ts`), stored upper case without the dash, shown
  `XXXXX-XXXXX` (`lib/invite-code.ts`). Made at sign-up; an account that
  predates the table (the owner's) gets its ten on the first look at `GET
  /api/v1/account/invites` (`ensureAccountInvites` — idempotent: a code
  that collides is skipped and another drawn).
- **A claim is atomic.** One conditional update (`... WHERE used_at IS
  NULL RETURNING code`; MemoryStore the same check) — two sign-ups racing
  on one code cannot both pass. The claim is taken before the account row
  is written; a sign-up that then loses the user-name race puts the code
  back (`releaseAccountInvite`, only while that taker still holds it).
- **Env knobs** (optional): `ACCOUNT_OPEN_SEATS` (default 10),
  `ACCOUNT_INVITES_PER_USER` (default 10); `lib/context.ts`.
- **`GET /api/v1/account/invites`** — a live session required; the
  signed-in account's own codes (`code`, `createdAt`, `usedAt`, `usedBy`
  the user name of whoever took it); never another's.
- **`displayName` is optional** in `AccountSignupSchema` now: omitted,
  the account's display name is its user name (`AccountSignupSchema`,
  signup route) — a create form with two fields.
- **The app is not changed.** Its AccountGate "Create account" still posts
  the same route and works while seats remain; after the tenth account the
  route's 403 sentence is shown there, and a person creates the account on
  the website and signs in on the app (the app has no field for a code).

### 2. Creating an account on the website

- **The landing's account panel box has two modes** (`app/sign-in.tsx`):
  *Sign in to your account* ↔ *Create an account*, a switch link under the
  form ("New to Deeparzak? Create an account"). Create mode adds the
  **Invite code (if you have one)** field full-width, the rule's sentence
  under the fields (`PASSWORD_RULE_TEXT`, from `lib/password-rule-text.ts`
  — no estimator in that tiny module — and the estimator
  `lib/password-policy.ts` loaded on demand, only when a person chooses
  create), a **Show/Hide** toggle on the password (NIST), and a weak
  password is refused under the field before anything is left for
  `/remote`. The box still sends nothing itself (its standing rule).
- **The hand carries the intent**: `SignInFields` gains `intent?: "signup"`
  and `inviteCode?: string` (`lib/browser/handoff.ts`, copied in `own()`).
  `/remote` on a sign-up hand posts `/api/v1/account/signup` (display name
  = user name, the code when given) instead of login, then runs the same
  `start` — the key derives from the password, the browser registers, the
  room opens. `name_taken` gets its own sentence ("That user name is
  already taken — try another, or sign in if it is yours."); everything
  else is the server's own message.
- **Links open create mode**: `/?create=1`, and `/?invite=CODE` (fills the
  code). The dashboard's "Copy invite link" copies
  `https://remote.deepflux.space/?invite=CODE`. `/remote`'s own sign-in
  form links "New to Deeparzak? Create an account" to `/?create=1`.
- **The `/account/login` page** (the old form, still the sign-in target
  for `/account`): its create mode gains the invite field, it reads
  `?mode=signup` / `?invite=CODE` and `?changed=1`; its back link reads
  "← remote.deepflux.space" (was "modelswarm").
- **Landing copy**: step 02 "Create your account here on the website, or
  on the app's first screen. Every machine that signs in with it appears
  in your list."; the box's note "New to Deeparzak? Create an account. The
  chats need a computer of your account online." The rest of the landing
  is untouched.
- **`/account` dashboard** gains an **Invite people** card: ten rows
  (`XXXXX-XXXXX`, a Copy invite link button — copies the link, says "link
  copied"), used ones struck through with "used by <user name>".

### 3. Changing a password

- **`POST /api/v1/account/password/change`**, body `{currentPassword,
  newPassword}` (strict schema, content-type JSON):
  1. live website session required (`requireAccountUser`);
  2. the per-IP "account" rate class (`guardAccountRequest`) and a
     per-account failure bucket `pwchange-fail:<userId>`
     (`LOGIN_FAILURES_PER_NAME_PER_MINUTE`, 5/min) — a stolen cookie
     cannot guess the current password at speed; the attempt after the
     fifth failure is refused outright (429);
  3. the current password is verified with `verifyPassword`; wrong → 401
     `invalid_credentials` "the current password is not right" and the
     failure is counted; nothing else changes;
  4. `passwordProblem(newPassword, user.userName)` → 400 `invalid_body`
     with the rule's sentence; a new password equal to the current one →
     400 "The new password must be different from the current one.";
  5. in this order (as the admin reset): `endAccountDevices(userId, now)`
     → `setAccountUserPassword(userId, hash, now)`, which also deletes
     every `user_sessions` row of the account (this session's included);
  6. 200 `{ok: true, devicesEnded: n}`, the `msw_session` cookie cleared
     (`Max-Age=0`), audit `account_password_changed` (counts only).
- **`/account` dashboard** gains a **Change password** card: current
  password, new password, "Show passwords" checkbox (both fields), the
  rule's sentence, the client-side pre-check via the lazily loaded policy,
  and one plain paragraph before the button: "Changing your password signs
  out every computer, browser tab and this website. Your account's room is
  re-keyed too: the Only Humans Chat starts fresh, and each computer joins
  again when you sign in with the new password." On success the page goes
  to `/account/login?changed=1`, which says "Password changed. Sign in
  again with your new password — and on every computer you use."
- **No app change**: each computer meets the ended session on its next
  heartbeat, signs out, shows its sign-in card; signing in with the new
  password derives the new key and joins the new room.
- **Option B (an account key wrapped by the password, keeping the room and
  its history) is NOT built** — the owner's word ("don't do option B").

## What was checked

- **Gates on the final tree** (see the release record for the numbers):
  `tsc --noEmit` clean; the whole suite against the throwaway local
  Postgres — including `tests/account-invites.test.ts` (the seat policy,
  ten codes per account, single use, normalisation, release, an account
  that predates the codes), `tests/account-invites-pg.test.ts` (the same
  rules on Postgres), `tests/account-password-change.test.ts` (401 without
  a session; wrong current; weak and same new passwords; the change ends
  machines and every session, clears the cookie, old password refused, new
  accepted; the failure bucket; JSON content-type), re-pinned
  `tests/landing.test.ts`, `tests/browser-handoff.test.ts` (the new hand,
  create mode); `tests/schema-ddl.test.ts` over migration 0020; `next
  build` clean.
- **A real-browser rehearsal against the local production build**
  (`rehearse-053.mjs`, a private throwaway Postgres database, migrations
  including 0020, `ACCOUNT_OPEN_SEATS=1` to force the invitation state):
  the box switches to Create an account with the invite field and the
  rule's sentence; a weak password refused at the landing; a strong one
  creates the account and lands in `/remote` signed in (display name
  defaulted to the user name; the local build has no mailbox store, so the
  chat says the mailbox refused its registration, as every local run
  does); `/account` shows Invite people with ten codes and Copy buttons
  and the Change password card; after logout a second sign-up without a
  code is refused at `/remote` with the invitation sentence and no
  session; `/?invite=XXXXX-XXXXX` opens create mode with the code filled
  in and creates the second account (the inviter's code shows used by it;
  the database: ten codes per account, one used, by the right person);
  the Change password card refuses a wrong current password ("the current
  password is not right"), accepts the right one, lands on
  `/account/login?changed=1` with the message; the old password answers
  401 and the new one 200, the session's user is the person again.
- **Looked at**: screenshots of the landing's create mode at 1440 × 900
  (the Create account button ends at 892px — in the first screen) and the
  dashboard's two new cards.
- **An independent security and correctness review of the built commit**
  (read-only, before the deploy) found two material issues and four minor
  ones and nits; all were fixed and the checks re-run: the open-seat
  check-then-act race (`createAccountUserWithin`), the two-statement
  password set (one CTE), the unserialised invite seeding
  (`fillAccountInvites`), the inline styles blocked by `/remote`'s CSP
  (classes), a stale comment and the 64-character code bound, and
  `signedIn:false` ignored by `/remote`. See "Limits" for each.
- **Not verified live by creating an account**: the standing rule is that
  no test account is created in production. The live read-back checks the
  policy without creating: a sign-up with a weak password answers 400
  `invalid_body` with the rule's sentence (which the closed state answers
  403 `signup_closed` for instead), the two new routes answer 401 without
  a session, and the account counter is unchanged. The invitation path
  itself is proven in the rehearsal and the tests.

## Limits, said plainly

- **The seat limit is held inside the write.** The first cut read the
  account count in the route and created the account later — with zxcvbn and
  scrypt between them — and an independent security review showed that an
  attacker could pass the last open seat with N concurrent sign-ups (an
  overshoot of up to N−1, not one). Fixed before the deploy:
  `createAccountUserWithin` re-checks the count inside the write — one
  transaction holding `pg_advisory_xact_lock(53005300)` on Postgres, a
  synchronous step in MemoryStore; a request that loses gets the same 403
  `invite_required` as a full house. An invited sign-up is not under that
  lock (it is allowed past the ten anyway): a race there costs at most one
  extra, legitimately invited account.
- **A password set is ONE statement on Postgres.** The review found
  `setAccountUserPassword` updated the hash and then deleted the sessions
  in two statements: a failure between them would leave the new password
  with old cookies alive. It is now one data-modifying CTE (the hash update
  and the delete commit together, or neither; MemoryStore does both in one
  synchronous step). The admin reset uses the same method and gains the
  same guarantee.
- **Invite seeding is serialised per owner** (`fillAccountInvites` — Pg:
  transaction + `pg_advisory_xact_lock(hashtext(owner))`; MemoryStore
  synchronous): two tabs at a first look cannot mint twenty codes, and a
  short seeding is topped up to the ten. A sign-up whose invite claim is
  released on a lost user-name race logs a failed release rather than
  masking the `name_taken` answer.
- **A code is a bearer token.** Whoever holds an unused one can create an
  account with it; they cannot read anything of the inviter's. Codes do
  not expire, and there is no revoke UI.
- **No email exists**: a forgotten password has no self-service route — the
  operator resets it (the admin route exists but `ADMIN_TOKEN` is not set
  on the VM; no reset script is built). Not in this change.
- **After the tenth account the app's Create account cannot be used** (it
  has no invitation field): create on the website, then sign in on the
  app. While seats remain the app's Create account works as before.
- **The old `/account` and `/account/login` pages keep their old styling
  and carry no CSP** — not asked for now (the study's item 3).
- A code over 64 characters is refused by the sign-up schema first (400
  `invalid_body`); 33–64 characters (or any other wrong shape) normalize to
  nothing and answer 403 `invite_invalid`.
- `/remote` writes no inline style: its policy's `style-src 'self'` blocked
  the two inline styles a first cut put on the new "Create an account" line
  (the link showed unstyled); it is classes in `remote.module.css` now (and
  a pin in `tests/browser-handoff.test.ts`). A 201 `signedIn:false` (the
  account exists, the session could not be minted) is honoured: `/remote`
  says so instead of starting.

## Traps met

- **A CSS `text-transform: uppercase` on `h2` changes `innerText`**: a
  rehearsal script waiting for "Invite people" never matched "INVITE
  PEOPLE" (the browser's innerText reflects the transform). Match
  case-insensitively across text that may be styled uppercase.
- **A CDP script that drives `Page.loadEventFired` must `Page.enable`
  first** — otherwise the event never comes, and the wait has no timeout
  unless one is written. The rehearsal hung on its first navigation while
  the page was fine; a watchdog exit was added.
- **A `Response` body can be read once**: a test helper that reads
  `res.text()` and hands the Response on breaks later `res.json()` calls.
- **A 20/min per-IP bucket meets a single-IP browser rehearsal**: the
  rehearsal set `MSP_RATE_ACCOUNT=200`; real users each have their own IP
  (the web server sets `X-Real-IP`).

## Undo

Migration 0020's rollback (`migrations-rollback/rollback-0020.sql`) drops
`account_invites`; the release before this one is kept on the VM; the
commits revert whole.

## Release record (2026-12-28)

**Follow-ups, same day.** (1) The owner could not find the
change-password form: the chat screen's rail never linked to `/account`.
The rail now carries an **Account** link next to Sign out (a link, not a
button — the rail's own pins); `browser-chats.test.ts` pins it; released
as `83b3715-1`. (2) The owner's word: the landing says how many open
accounts are left and that after them sign-up is by invitation. The
account panel now carries the seats line — **"9 of the first 10 accounts
are open. After that, sign-up is by invitation."** (or "The first 10
accounts are taken. Sign-up is by invitation only.") — a client island
(`app/signup-seats.tsx` + `lib/signup-seats.ts`) fed by the real numbers
from `/api/v1/stats` (`signupOpen`, `openSeatsLeft`, `openSeatsTotal`,
computed from the same context the signup route enforces, so the page
cannot drift from the policy; the count clamps at zero and says nothing
while sign-up is closed); the page stays static, and a failed fetch
leaves the line quietly absent. Tests: `tests/signup-seats.test.ts` and
`tests/stats.test.ts`. Released as `3b481bd-1`.

**Follow-up, 2026-12-30.** The owner's order: a live world population
counter on the landing, under the technical details. Built as the page's
fourth client island (`app/world-population.tsx` + `lib/world-population.ts`):
the World Bank's latest mid-year estimate (CORS-open), shown moving at the
pace its two latest annual figures imply — the owner's own arithmetic, with
the answer treated as untrusted data (only sane annual figures are used; a
figure without a rate shows still; an unusable answer says "Could not load
data"). The landing's CSP loosens `connect-src` for that one origin
(`https://api.worldbank.org`), as a replace of /remote's own text so the
two cannot drift apart — /remote keeps `'self'` alone (`browser-csp.test.ts`
pins both). The D3 no-timers allowance names the island file, like the
browser client's page before it (`meta.test.ts`). Released as `facb50f-1`.

**Commits.** `fd83465` (the feature) and `e845c4a` (the security review's
fixes) on `feat/browser-client`, pushed to `feat/account-password-rule` of
`ex4n1m0/modelswarm-protocol`; plus the study `31c016f`. `e845c4a` is the
release.

**The release.** `deploy-vm/site-release-pack.sh e845c4a-1`: tree equals
the commit (0 files differ); build id `LpTZmrS_ips7e_uhDwQLj`; tarball
21,217,685 bytes, sha256 `9b52bd05…d6cd6`; uploaded with `gcloud compute
scp`, checksum compared on the VM. `vm-site-deploy.sh e845c4a-1` as root:
dependencies already installed; **migrations: apply
`0020_account_invites.sql`** (0018, 0019 skipped as already applied);
landing on 127.0.0.1:3211 HTTP 200; service active; releases kept
`d56ec6a-1`, `eee305d-1`, `e845c4a-1` (**rollback point `eee305d-1`**);
disk 2.1G free, memory 471 MB available.

**The flag, after the release was live** (`vm-site-signup-open.sh`, root):
`ACCOUNT_SIGNUP_OPEN=1` appended to `/etc/deeparzak-site/env` (21 lines,
mode 600 root: one line added, no other value touched); service
restarted; landing 200. The order matters: with the old code the flag
would have opened unlimited sign-ups.

**Read back from outside** — `verify-site-053.sh`, **46 OK, 0 FAIL**, and
no account created: the landing carries one policy header equal to
`/remote`'s; `/account` and `/account/login` carry none; the build id on
the landing, `/remote`, `/account`, `/account/login` equals the build's;
the scripts the four pages name are served and carry `inviteCode`, `intent`,
`/api/v1/account/signup`, `/?create=1`, `/api/v1/account/invites`,
`/api/v1/account/password/change`, `Copy invite link`, `room is re-keyed
too`, `Password changed. Sign in again`; `GET /api/v1/account/invites` and
`POST /api/v1/account/password/change` answer 401 without a session (and
with an unknown cookie); a text/plain body is refused 400; **sign-up is
OPEN under the policy** — a weak password is answered 400 `invalid_body`
with the rule's sentence (the closed state is 403 `signup_closed`); an
offered unknown code and a wrongly shaped code answer 403
`invite_invalid`; **the account count before and after was 1**; the
manifest is unchanged (0.22.1), both installers answer whole by HEAD, the
counted route answers 302 to a HEAD.

**Not live-created:** by the standing rule no test account is created in
production, so the invitation path itself was not driven against the live
database; it is proven by the tests and by the real-browser rehearsal
against the local production build with a private Postgres database (run
before and after the review fixes: create from the landing, weak password
refused, ten codes, invitation required without a code, `/?invite=CODE`
prefilled, change password with old refused and new accepted). The
owner's account is 1 of the 10 open seats; its dashboard's first look
mints its ten codes — with `ACCOUNT_SIGNUP_OPEN=1` in the VM's env file.
