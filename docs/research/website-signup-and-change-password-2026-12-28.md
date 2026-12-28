# Website sign-up and changing a password — a study (2026-12-28)

Status: **decided by the owner on 2026-12-28** ("yes let's do 1 and 2, don't
do option B … open for the first 10 people, after that only by invite, each
person will have 10 invites … if we don't need to change the app is
better"); being built as ADR-053. The study answers: how to let a person
create an account on the website, and how to let a signed-in person change
their password — what existed before, what a password change does to the
account's sealed data, what good practice says, and the options with a
recommendation. **A correction (2026-12-28, caught while building):** the
first version of this study said the admin reset leaves website sessions
alive. It does not: `setAccountUserPassword` deletes every `user_sessions`
row of the user (both stores), so a reset — and a change — signs the
website and browsers out too; the text below is corrected.

The two things the owner asked to work on (2026-12-28): "Create new account
on the website, and also change password, do a study on how to best execute
these".

---

## 1. What exists today — read from the code

### The account

- **An account is a user name and a password. No email, no recovery
  address.** The user name is trimmed and lower-cased, 3–32 characters of
  `a–z 0–9 . _ -`, first and last a letter or digit
  (`lib/schemas.ts:327`), so `Alice` and `alice` are one account. A display
  name (1–64 characters) is asked at sign-up (`AccountSignupSchema`,
  `lib/schemas.ts:351`).
- **The password rule** (`lib/password-policy.ts`): ≥ 12 characters, ≤ 128,
  must not contain the user name (also stripped, reversed, both), and must
  score 4/4 on zxcvbn for its first 24 code points and for the same with
  repeated filler collapsed. One sentence: "At least 12 characters, and not
  your user name — three or four unrelated words, or a long random one."
  Applied at sign-up, the admin reset — and would be applied at a password
  change. Never at sign-in.
- **Storage**: scrypt N=2^16, r=8, p=1, 16-byte salt, 64-byte hash,
  self-describing string (`lib/passwords.ts`).
- **Website sessions**: `msw_session` — HttpOnly, Secure, SameSite=Lax, 14
  days (`lib/account-auth.ts`, `lib/constants.ts:26`), a row in
  `user_sessions`; a Bearer header is accepted too.
- **Machines**: each installation has its own binding (`account_machines`,
  active or revoked) and its own session rows (`sessions`); a machine signs
  in with **user name + password** through the MSP1-signed device login
  (`/api/v1/auth/device/login`) and gets a device token saved with the
  account key in the Windows credential store.

### Sign-up today

- **The route exists**: `POST /api/v1/account/signup` — body
  `{userName, password, displayName}`; rate class "account", 20 a minute
  per IP before anything is parsed (`lib/guard.ts`, `lib/ratelimit.ts:33`);
  the password rule; unique name (409 `name_taken`); scrypt hash; creates
  the user; signs in at once (201 + `msw_session` cookie; a session-mint
  failure still creates the account, `signedIn: false`).
- **It is closed by a flag**: `ACCOUNT_SIGNUP_OPEN === "1"`
  (`lib/context.ts:95`); unset, the route answers 403 `signup_closed` — and
  answers it before running the password estimator. **The flag is not set
  on the live VM** (`deploy-vm/README.md` "what is left out on purpose").
  On 2026-12-28 the live site has one account: the owner's
  (`/api/v1/stats`: accounts 1).
- **There is a sign-up form, but nobody reaches it**: `/account/login`
  (`app/account/login/page.tsx`) toggles between Sign in and Create
  account (display name, user name, password; the rule's text under the
  field; the estimator module, about 800 KB, loaded on demand; a client-side
  pre-check; on success `window.location.assign("/account")`). It is a page
  in the old navy style, titled with a "← modelswarm.deepflux.space" link,
  carrying no Content-Security-Policy, and **no page links to it** — only
  `/account` sends a signed-out visitor to it.
- **The app has the same toggle**: its first screen (AccountGate) has
  "Create account" and calls the same route (`swarm.rs device_signup`).
- **The landing says the account is required and offers only signing in**:
  the account panel of the new landing (ADR-052) has the sign-in box, and
  under it "New here? Create your account on the app's first screen." The
  box posts nothing itself; it leaves `{userName, password}` in the
  document's memory and moves to `/remote`, which posts
  `/api/v1/account/login` (`lib/browser/handoff.ts`, `app/sign-in.tsx`).
- **Who pays when someone creates an account**: the agent's model calls go
  through the site with the site's own key (`MODEL_API_KEY`, the owner's
  Venice key); every account has a daily allowance of 300 calls
  (`AGENT_DAILY_LIMIT`, `lib/constants.ts:135`, table `agent_allowance`)
  and no other per-person limit exists. The app is a public download.
  **Open sign-up therefore means anyone can create accounts and spend the
  owner's model allowance — 300 calls per account per day, as many accounts
  as 20 a minute per IP allows.**

### Changing a password today

- **No self-service route and no UI anywhere**: not on `/account`, not in
  the app's Config menu (it holds Settings, Sign out and the two themes
  only).
- **Only an operator reset exists**: `POST /api/v1/admin/account/reset-password`
  (`X-MSP-Admin` = `ADMIN_TOKEN`), body `{userName, newPassword}`: the
  password rule, then **end every machine binding and device session**
  (`endAccountDevices`), then store the new hash (`setAccountUserPassword`,
  which **also deletes every `user_sessions` row of the user** — both
  stores). **`ADMIN_TOKEN` is not set on the VM** (`deploy-vm/README.md`),
  so today there is no way to set a password over HTTP in production.
- `endAccountDevices` (`lib/store.ts:1950`, `:3900`) sets
  `account_machines.status = 'revoked'` and expires the `sessions` rows of
  those installations. "Sign out everywhere"
  (`/api/v1/account/sessions/revoke-all`) deletes every `user_sessions` row
  of the user.

### The fact that shapes everything: the password derives the account's key

- **At sign-in, every machine makes the account key from the password**:
  Argon2id (64 MiB, t=3, p=1, 32 bytes) over a salt
  SHA-256("DeepMulti-account-v1|" + canonical user name). The app
  (`apps/desktop/src-tauri/src/swarm.rs:186`, `account_key_for`) and the
  browser (`lib/browser/account-key.ts`, `accountKey`) compute the same
  bytes — pinned by test vectors. It is kept in the Windows credential
  store beside the device token (app) or in memory only (browser) and is
  **never sent to the server**.
- **The account's room — the machine group and the Only Humans Chat — is
  stretched from that key**: `roomKey = effective_gk(account_key,
  "deeparzak")`, `roomId = global_room_hex(roomKey)`
  (`human_chat.rs:154` `room_id_for_word`, `ACCOUNT_ROOM_WORD`;
  `lib/browser/account-key.ts` `accountRoom`). Every machine reports that
  room id in its heartbeat; the tracker stores it (`account_machines.room_id`)
  and shows a browser only its last 8 characters (`roomSuffix`).
- **The browser client cross-checks**: its own derived room must end with
  the suffix the account reports, or it stops with "This account's
  computers are still in its previous room — sign in on one of them first."
  (`lib/browser/start.ts` `roomMatchesSuffix`, `lib/browser/node.ts:260`
  `ROOM_MISMATCH`). The app's `report_room` refuses the same way when the
  saved key is not the one running (`swarm.rs:294`).
- **So a different password is a different account key, and a different
  room id for the same word.** The design said so from the start (the
  app's ADR-019: "a different password re-keys every room"); the admin
  reset already ends every machine binding for exactly this reason. The
  consequences of a password change are therefore:
  1. every computer must sign in again with the new password (its next
     heartbeat, a minute at most, meets an ended session → the sign-in
     card);
  2. the machines rejoin under the new room id as they sign in, one by one;
  3. **the room starts fresh**: the people's chat history, and any task
     sealed under the old key still on its way, belonged to the old room
     and is not reachable under the new key;
  4. a browser tab still holding the old session and the old password's
     key would fail the suffix check or be signed out — it must sign in
     again too.
- **What is NOT affected**: the Commander's files (sealed between the
  installations' own keys, Noise_XX with server-signed tickets — no
  password in it); the account's directory rows and bindings themselves;
  the account's name.

---

## 2. What good practice says

Read on 2026-12-28 from the sources named:

- **OWASP Authentication Cheat Sheet** — a Change Password feature needs
  "Current password verification" ("ensure that it's the legitimate user
  who is changing the password"); generic error messages to prevent
  enumeration; allow paste into password fields; no composition rules;
  "Avoid requiring periodic password changes"; block common passwords.
- **OWASP Password Storage Cheat Sheet** — Argon2id minimum "19 MiB of
  memory, an iteration count of 2, and 1 degree of parallelism"; scrypt
  "minimum CPU/memory cost parameter of (2^17), a minimum block size of 8
  … and a parallelization parameter of 1"; when the work factor rises,
  "re-hash their password with the new work factor" at the next sign-in.
  (Our scrypt is N=2^16 — one notch under that sheet's newest floor; the
  account-key Argon2id at 64 MiB, t=3 is comfortably above it. Raising
  scrypt's N re-hashes each account at its next sign-in for free — worth
  doing whenever a password is set.)
- **OWASP ASVS** — password change "requires the user's current and new
  password" (V2.1.6 in ASVS 4); and after a successful change, the user is
  offered to "terminate all other active sessions" (ASVS 3.18) — a stolen
  session must not outlive the password it was stolen with (CWE-613).
- **NIST SP 800-63B-4** (as summarized by several secondary sources; the
  primary PDF was not fetched) — shall not force periodic changes; shall
  allow password managers / autofill; should allow paste and offer a
  show-password option; blocklist; 15+ characters for single-factor, accept
  64+; no composition rules.
- **How end-to-end encrypted products do it** — 1Password's security design
  white paper: "A change of account password or Secret Key does not create
  a new personal keyset, it only changes the Account Unlock Key (AUK) with
  which the personal key set is encrypted." (the data stays, the wrap
  changes). Bitwarden: changing the master password re-wraps the account
  encryption key; the web vault session is logged out and other apps
  re-authenticate within the hour; rotating the account's encryption key is
  a separate, dangerous option.

**The lesson**: a password change that keeps the sealed data intact needs
an indirection — a random account key wrapped by a key derived from the
password. Deeparzak chose the direct derivation on 2026-11-30; so today a
password change is a re-key, unless the wrapped-key design is built first
(section 3.2, Option B).

---

## 3. How to best execute the two features

### 3.1 Create an account on the website

Goal: a visitor who reads "Account required" on the landing can create the
account right there and land in the browser client ready to go; one place
for the password rule and its sentence; no second typing of the password;
the app's own "Create account" keeps working.

**Recommended: create-account mode in the landing's account panel, carried
out by `/remote`.**

- The panel's box gets two modes: *Sign in to your account* ↔ *Create an
  account* (a quiet link under the button: "New to Deeparzak? Create an
  account"; in create mode "Have an account? Sign in").
- Create mode shows: **User name** (hint: 3–32 characters; letters, digits,
  `.` `_` `-`), **Password** (the rule's sentence under the field from the
  lazily loaded rule module, the same as `/account/login` does today; a
  Show/Hide toggle — NIST), and optionally **Display name** — blank sends
  the user name (a one-line server change: `displayName` optional in
  `AccountSignupSchema`, defaulting to the user name; or a third field
  always shown). Recommended: two fields, display name defaults to the user
  name.
- **The box keeps its rule: it sends nothing itself.** It hands
  `{userName, password, intent: "signup"}` through the same memory hand
  (`lib/browser/handoff.ts` — `SignInFields` gains `intent?: "signup"`) and
  moves to `/remote` in the same document.
- **`/remote` does the call**: on a sign-up hand it posts
  `/api/v1/account/signup` instead of `/api/v1/account/login`; a 201 sets
  the cookie and the existing `start(password, identity)` runs unchanged
  (derive the key, check the room, register the browser, open the chat).
  Errors are shown on the form in the server's own sentence: `name_taken`
  ("That user name is already taken — try another, or sign in if it is
  yours."), `invalid_body` (the rule's sentence), `signup_closed` ("Account
  creation is currently closed."), `rate_limited`, network.
  `/remote`'s own sign-in form gets the same link, for someone who lands
  there directly.
- **After creating, the browser client has no computer to talk to yet**
  (the account's room has no host until a computer signs in). The empty
  state should say so and point to the download: "Install Deeparzak on a
  computer and sign in with this account." (The page already says the chats
  need a computer of the account online; this makes the next step plain.)
- **Landing copy**: the sign-in note becomes "New to Deeparzak? Create an
  account. The chats need a computer of your account online."; step 02
  "Create your account on the app's first screen" becomes "Create your
  account here or on the app's first screen…"; the technical table's
  "the account" row stays. `tests/landing.test.ts` and
  `tests/browser-handoff.test.ts` are re-pinned with the new sentences and
  the hand's `intent`.
- **The old `/account/login` create mode stays** (the app and direct
  visitors); its stale "← modelswarm.deepflux.space" link should read
  "← remote.deepflux.space" (href is already `/`).

**The one real decision: who may create an account?** Today's flag says
closed. Three ways to open it:

| | What it means | Cost / risk |
|---|---|---|
| **A. Open to anyone** | any visitor creates an account | anyone can install the app and spend the owner's model allowance (300 calls per account per day), as many accounts as 20/min/IP allows; names squattable. Needs a guard first: a shared daily cap across all accounts (new work on the model route) or monitoring |
| **B. An invitation code (recommended)** | `ACCOUNT_SIGNUP_CODE` in the VM's env — a word the owner shares; the form shows a quiet "Invitation code" field; the server compares it in constant time and answers 403 when it is missing or wrong; with no code set, no field is needed | one small server check + one field + tests. The owner adds people without opening the door to strangers; change by editing one env line and restarting |
| **C. Stay closed** | as today; the owner flips `ACCOUNT_SIGNUP_OPEN=1` only for a moment when needed | nothing to build; no one can create an account on the website |

Recommendation: **B now** — it is what makes "Create an account" true on
the site without handing the owner's model key to the internet; A when the
owner wants a public product and a shared spend guard exists. Whichever is
chosen, the flag `ACCOUNT_SIGNUP_OPEN=1` goes into the VM's env (one line
and a restart).

**A forgotten password has no self-service route** (no email exists). The
operator resets it: the admin route needs `ADMIN_TOKEN` over HTTP (not set
on the VM). Recommended instead: a small root-only script in
`deploy-vm/` (`vm-site-set-password.sh <userName>`, reads the new password
from a root-only file or stdin, applies the same rule, ends devices and
sessions, prints counts only) — no long-lived admin token exposed. Worth
saying on the sign-in form: "Forgot your password? Ask the operator."

**Optional in the same pass**: bring `/account` and `/account/login` to the
landing's design (paper and ink) and give them a Content-Security-Policy
(they carry none today — every page with a password form should; the
landing already has `/remote`'s policy). If the pages keep inline `style=`
attributes in their server HTML, the policy needs a test in a real browser
before it ships.

### 3.2 Change a password

Goal: a signed-in person can set a new password themselves, with the
current password asked for, in true words about what changes, and with
every stale session and key put out of use.

**Recommended (Option A — "changing the password re-keys the account",
said plainly).** It uses today's key derivation unchanged; **no app release
is needed** — machines react on their own.

**Server: `POST /api/v1/account/password/change`**, body
`{currentPassword, newPassword}`:

1. Requires a live website session (`requireAccountUser`); the account is
   the session's user — no user name in the body.
2. Rate limit: the per-IP "account" class and a per-account failure bucket
   (`pwchange-fail:<userId>`, 5/min — the login-failure rule) so a stolen
   cookie cannot guess the current password.
3. Load the user; verify `currentPassword` with `verifyPassword`
   (timing-safe); wrong → 401 `invalid_credentials` with a plain sentence
   ("The current password is not right."), and count the failure.
4. `passwordProblem(newPassword, user.userName)` → 400 `invalid_body` with
   the rule's sentence; also refuse a new password equal to the current one
   ("The new password must be different.").
5. **In this order** (so a failure in the middle leaves the old password
   valid with the machines ended — never a new password with old sessions
   alive; the admin reset does the same): `endAccountDevices(userId, now)`
   → `setAccountUserPassword(userId, new hash, now)` (which also deletes
   every `user_sessions` row of the user — website and browsers sign out).
6. Answer 200 `{ok: true, devicesEnded: n}` and clear the cookie
   (`sessionCookieHeader("", 0)`); log `account_password_changed` (counts
   only). The current tab is signed out too — deliberate: its key was the
   old password's and its room is gone.

**Website UI — on `/account`**, a "Change password" card between the
profile line and "Your machines":

- **Current password**, **New password** (Show/Hide toggle; the rule's
  sentence under it, lazily loaded; client-side pre-check as sign-up does
  today).
- One plain paragraph above the button, in true words:
  "Changing your password signs out every computer, browser and this
  website. Your account's room is re-keyed: the Only Humans Chat starts
  fresh, and each computer joins again when you sign in with the new
  password."
- On success the page says "Password changed. Sign in again with your new
  password." and goes to the sign-in page (`/account/login?changed=1`
  shows the line; the landing's box and `/remote`'s form work too).
- Errors inline: wrong current password; the rule's sentence; same
  password; rate limited; network.
- No confirm field needed if Show/Hide is there (typos are seen); add a
  Confirm field only if the owner prefers the classic form.

**What each side does afterwards, without any app change**:

- each computer: its next heartbeat (within a minute) meets an ended
  session → it signs out → its sign-in card; the person signs in with the
  new password; the app derives the new key and joins the new room;
- an open browser client: its session is gone → it ends and shows the
  sign-in form;
- the owner's account today has one machine set; in practice: sign in
  once more on each computer with the new password.

**Option B — "the account key wrapped by the password" (only if keeping
the room and its history across a password change matters).**

- A random 32-byte account root key per account, stored on the server only
  wrapped (sealed) under `KEK = Argon2id(password, user name)`; sign-in
  fetches the wrapped blob and unwraps it (the browser in memory, the app
  into its credential store); the room is derived from the root key, so it
  never changes with the password.
- A password change re-wraps the same root key under the new password:
  room id unchanged, machines keep their key, chat history stays; other
  sessions can stay — as 1Password and Bitwarden do.
- What it costs: a protocol change on all three sides (a `wrapped_key`
  column and route on the server, the browser's sign-in path, a **new app
  release** 0.23.x so machines learn to unwrap) and a migration: for an
  existing account the first root key is the key its current password
  derives, so machines on old builds still derive the same value while the
  password is unchanged — after the first change under the new scheme,
  every machine must be on the new build.
- It is a release-sized project of its own; **not needed for "change
  password" to exist**. Recommend A now and B only on the owner's word.

**Later, optional**: the same route accepting a machine's own session
(request signed by the installation, `x-msp-session`) would put "Change
password…" in the app's Config menu; the app would sign itself out on
success. Needs an app release; the website card is enough for now.

---

## 4. What the work would touch (for the estimate)

| Piece | Files | Size |
|---|---|---|
| Sign-up in the landing panel + `/remote` | `app/sign-in.tsx`, `app/page.tsx`, `app/remote/page.tsx`, `lib/browser/handoff.ts`, `lib/schemas.ts` (display name optional), `lib/context.ts` (sign-up code), `app/api/v1/account/signup/route.ts`, `tests/landing.test.ts`, `tests/browser-handoff.test.ts`, `tests/account-login.test.ts` (+ a new route test) | 2–3 h |
| Invitation code (if chosen) | `lib/context.ts`, `signup/route.ts`, the create form, a test | + 1 h |
| Change password | new `app/api/v1/account/password/change/route.ts`, `app/account/page.tsx`, a small client island for the card, tests (route + Postgres), possibly `lib/passwords.ts` N bump | 1.5–2.5 h |
| Operator reset script | new `deploy-vm/vm-site-set-password.sh`, README line | + 0.5 h |
| Optional: `/account` and `/account/login` restyled + CSP | `app/account/**`, `app/globals.css`, `next.config.mjs`, `tests/browser-csp.test.ts` | + 1–2 h |
| Gates and release of the site | `tsc`, the suite with the local Postgres, `next build`, `site-release-pack.sh`, VM deploy, read-back | ~30 min |

The owner's look at the result before/after the release, as always.

---

## 5. The decisions the owner has to make

Answered by the owner on 2026-12-28:

1. **Who may create an account?** — **the first 10 accounts open; after
   that only by invitation; each account has 10 single-use invites.** (Not
   the invitation-code `ACCOUNT_SIGNUP_CODE` of the table above: a small
   invitation system on the website — a table of codes, 10 per account, the
   open-seat count against 10; built as ADR-053.)
2. **Password change: accept the re-key** — **yes; Option B is not
   done.** No app release is needed.
3. Restyle of `/account` and `/account/login` + CSP — not asked for now.
