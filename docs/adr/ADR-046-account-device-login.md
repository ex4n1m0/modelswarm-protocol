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
   `{email, password, move?}`. The account's credentials are checked exactly
   like the website's `/account/login` (scrypt against the stored hash, the
   dummy hash for an unknown email, one byte-identical `401
   invalid_credentials` for both). On success the binding is made HERE and
   an account device session is minted:
   `200 {token, expiresAt, account:{userId,email,displayName}}`.
2. **One request proves both sides.** The person at the machine proves the
   account (the password); the machine proves itself (the envelope is
   verified against the public key it registered at `/auth/device/start`).
   Neither alone binds anything.
3. **A machine active under another account is refused** — `409
   already_bound`, the owner's masked email in the message — unless the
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
  buckets are per warm lambda instance. Unknown email and wrong password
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
  email (first character and domain) to someone who has just proved a
  different valid account at that machine — the same masking the claim
  prompt already shows. The login response carries the signed-in account's
  email and display name in full (the person typed the email).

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
- **Failed sign-ins are bounded per email** (S6): five a minute on the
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
