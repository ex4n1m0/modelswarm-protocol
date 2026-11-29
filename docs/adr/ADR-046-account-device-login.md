# ADR-046: Account sign-in from the DeepMulti client — a device joins an account by itself

Status: **Accepted in principle by the product decision it serves** (the
owner's ADR-019 in the Remote/DeepMulti repo, 2026-11-29: one login in the
client, the machine joins the account with no dashboard approval, machines
of one account trust each other). This record covers the tracker's side.
Security review: run 2026-11-29; what it changed is recorded below.

## Context

The account layer (migration 0008, ADR-013 P1/P2 in the DeepMulti repo)
binds a machine to an account through a pairing code: the app shows an
8-character code, the owner types it on the website dashboard, and the
machine confirms the claim (migration 0010). That protects a machine whose
code was seen by someone else, but it makes every new machine a two-place
job — the app and the website — and it re-enrols every 24 hours (the device
session's TTL).

The owner wants the first-run flow to be: install → sign in with the
account → the machine is in the account. Nothing on the website.

## Decision

1. **`POST /api/v1/auth/device/login`** — signed by the DEVICE exactly like
   `/auth/device/complete` (MSP1 envelope, no session yet), body
   `{userName, password, move?}`. The account's credentials are checked exactly
   like the website's `/account/login` (scrypt against the stored hash, the
   dummy hash for an unknown user name, one byte-identical `401
   invalid_credentials` for both). On success the binding is made HERE and
   an account device session is minted:
   `200 {token, expiresAt, account:{userId,userName,displayName}}`.
2. **One request proves both sides.** The person at the machine proves the
   account (the password); the machine proves itself (the envelope is
   verified against the public key it registered at `/auth/device/start`).
   Neither alone binds anything.
3. **A machine active under another account is refused** — `409
   already_bound`, the owner's masked user name in the message — unless the
   body carries `move:true`, the client's CONFIRMED answer to that refusal.
   A move revokes the old owner's row first; `bindMachineToAccount`'s
   exclusivity check and the partial unique index keep exactly one active
   owner under any race. A machine already active under the SAME account
   keeps its row (an owner-set label survives a repeated sign-in).
4. **`POST /api/v1/auth/device/logout`** — signed, with the session. The
   machine leaves its account: its active binding is revoked and its
   session is aged out (`expires_at = now`; the row stays as the
   installation's census tombstone, so `countEnrolledInstallations` does
   not move). Idempotent.
5. **Account machines stay signed in.** A session minted by the login lives
   `ACCOUNT_SESSION_TTL_MS` (30 days), and every accepted account heartbeat
   moves that expiry 30 days ahead again (`Store.extendSession`, never
   backwards) and returns it as `sessionExpiresAt`. A machine online at
   least once in that span never signs in again; one that is off longer
   does. The pairing-code enrolment keeps its 24-hour session; a machine it
   binds gets the sliding lifetime from its first heartbeat.

## Security analysis

- **Password guessing.** Three bounds on the new route: the per-IP
  `account` bucket (20/min — the website login's), a per-installation bucket
  (6/min: a person signs in once, a script guessing passwords does not),
  and the scrypt cost of every attempt. As everywhere in this service the
  buckets are per warm lambda instance. Unknown user name and wrong password
  are indistinguishable in body and in work done.
- **Binding hijack.** A binding needs the account's password AND the
  installation's key. Someone who sees a password cannot bind a machine
  they do not hold the key of; someone at a machine can bind only an
  account they can sign into — and into a machine that is nobody else's,
  unless they also confirm the move at that machine (the `move` flag).
- **Replay.** The password rides inside the signed body: the envelope's
  timestamp window, single-use nonce and body digest apply unchanged; TLS
  covers it on the wire (the client refuses plain HTTP off loopback).
- **The session token.** Useless alone — every route that takes it also
  requires the installation's signature.
- **Revocation does not wait for the 30 days.** The dashboard's revoke (or
  the machine's own logout) drops the binding; the directory and the
  heartbeat answer 404 from then on and the client signs itself out within
  one poll. An admin password reset ends the machines too (see the review
  section below). "Sign out everywhere" concerns website sessions
  (`user_sessions`) only — it says so. A device session is the machine's,
  not the browser's; the dashboard's machine list is where machines go.
- **What a stolen device key + session means** is unchanged from the
  device-seed theft model of ADR-013 P2 gate (d): the holder can act as
  that installation until the dashboard revokes the machine.
- **Disclosure.** `already_bound` names the owning account by its masked
  user name (the first character only — `alice` shows as `a***`) to someone
  who has just proved a different valid account at that machine — the same
  masking the claim prompt already shows. The login response carries the
  signed-in account's user name and display name in full (the person typed
  the user name).

## Consequences

- The dashboard's pairing-code approval and the device-side claim handshake
  stay as they are for anyone already using them; the DeepMulti client stops
  using them (ADR-019 retires that role with its step 1).
- Two new store methods (`extendSession`, `expireSession`) in both stores;
  the Postgres suite covers them.
- Deployment: additive routes and one heartbeat-side UPDATE; the migrations
  this rides on (0008–0011) are additive too. The production tracker was
  last deployed 2026-10-21, before any of the account routes — deploying
  this deploys those as well, and runs those migrations.

## Security review (independent, 2026-11-29) — what it changed here

- **A password reset ends every machine of the account** (finding S1). A
  stolen password lets a machine join by itself, so a reset that left those
  bindings alive would have recovered nothing. The admin reset now revokes
  them all and ages out their device sessions; each machine shows its
  sign-in card again. "Sign out everywhere" stays what it says — website
  sessions.
- **Failed sign-ins are bounded per user name** (S6): five a minute on the
  website login and the device login alike, in one shared bucket. The
  per-IP and per-installation buckets key on things a guesser chooses
  freely.
- The device login's answer carries `Cache-Control: no-store`; a move logs
  the previous owner (masked).
- A machine that signs in again after a revoke keeps the label its owner
  gave it.
- Not changed, and open: a dashboard revoke leaves the device session row
  valid. Nothing on the account routes accepts it once the binding is gone
  (the directory and the heartbeat answer 404), and the honest client ends
  the session itself on that answer.
- The review's blocker was on the client side (pairings made silently by
  account trust outliving the membership) and is recorded with the client:
  ADR-019 in the DeepMulti repo.

## Amendment (2026-11-29) — an account is a user name, not an email

The owner, 2026-11-29: "let's make it simple without email first, just
user name and password, do it". An account is identified by a USER NAME
everywhere an email address used to be: the JSON field is `userName`
(signup, login, `/me`, the device login's body and its `account.userName`,
the admin password reset), the column is `account_users.user_name`, the
signup conflict is `409 name_taken`, and the failed-sign-in bucket is per
user name (`login-fail:<userName>`, lower-cased).

**The rule.** 3–32 characters out of letters, digits, `.`, `_` and `-`; the
first and the last character a letter or a digit; trimmed and stored in
lower case, so "Alice" and "alice" are one account. An address is no longer
a name (`@` is not in the alphabet), and the strict schemas refuse the old
`email` key.

**Migration 0012 renames the column** (`email` → `user_name`); existing
rows keep their value. The rule lives in request validation, not in a
CHECK, so a row that still holds its address is left as it is — and does
not match the rule: that account cannot sign in, on the website or from a
device, until an operator renames it by hand.

**What this changes above.** The masked owner is now `a***` — the first
character only, where an email also showed its domain — so the claim
prompt and the `already_bound` message reveal less. Unchanged: password
rules, scrypt, sessions, the display name (the person's own name, still
`displayName`) and the device sign-in flow itself.

## 2026-11-29 — machines are grouped by room (ADR-019 step 2)

Step 2 of ADR-019 in the app repo. The trust named at the top of this
record — machines of one account trust each other — is narrower from here:
after signing in, each machine joins a **room** by a *room word*, and the
machines that share the word see and trust each other. Machines of the same
account in different rooms do not.

**The word never reaches the tracker.** The app derives a room id from the
word off-line (Argon2id + hash; 32 lowercase hex characters) and reports
only that id. The tracker receives and stores the id, never the word.

**The heartbeat carries it as `roomId`**, under the rule `signalingDeviceId`
already has: present with an id — set; present `null` — the machine left
its room; absent — the stored one stays (a bare liveness payload). Anything
but 32 lowercase hex characters is `400 invalid_body`, like every other
malformed field. The schema stays strict, so a client that sends `roomId`
to a tracker without this change gets `400 invalid_body`; the app then
sends that heartbeat again without the field and leaves it out for a
while, so a client with this change works on either tracker. A client
WITHOUT it on this tracker sees no machines (it never reports a room).

**The directory is scoped to the caller's room.** `GET /account/directory`
looks up the caller's own active row and answers with the account's ACTIVE
machines that are in the caller's room, the caller itself included; each row
carries `roomId`. A caller in no room gets `{"machines": []}`, and a machine
in no room is in nobody's list. The account is still the outer boundary —
the same room id under another account is not listed — and an unbound or
revoked caller gets the same `404 unknown_machine` as before.

**The website is not room-scoped.** The dashboard's machine list still shows
every machine of the account, each with its room: the last eight characters
of the id (`roomSuffix`), or "no room". The API gives out only those eight
characters, never the full id — a full id is all a still-bound machine needs
to name itself into a room it was moved out of (security review).

**Migration 0013** adds the nullable column `account_machines.room_id`; NULL
is a machine in no room. The heartbeat is the only writer, and every
binding starts at NULL: a re-bind — a machine that signs in again after a
revoke — resets liveness, the signaling mapping and the room, until the
machine's next heartbeat says otherwise.
