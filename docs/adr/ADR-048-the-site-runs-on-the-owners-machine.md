# ADR-048: The site runs on the owner's own machine — the account server, the website and the model route, behind the same two names

Status: **Live** since 2026-12-27 09:13 UTC, as release `dfcd521-1` on the
VM `msp-relay`. Ordered by the owner on 2026-12-27, in two messages: "Everything
down on vercel can be moved to the VM ?" and "If need to upgrade vercel to
pro is ok, we just try to minimise spending". The recipe is
`apps/tracker/deploy-vm/README.md`.

## Context

At about 08:08 UTC on 2026-12-27 every deployment of the owner's Vercel team
began to answer `402 Payment Required` with `X-Vercel-Error:
DEPLOYMENT_DISABLED` — six sites, among them Deeparzak's account server, its
website and its model route. The team had moved to the free Hobby plan that
morning; Vercel's page for that error names usage and billing as its causes,
and the CLI cannot show the number (the dashboard's Usage page can). It comes
back by itself only when the plan's allowance resets, or at once on the Pro
plan ($20 a month before usage).

By then the account database and the mailbox store were already on the VM
(ADR-047). Deeparzak's site was the last piece on a platform that could stop
serving it.

## Decision

The site runs on the owner's VM, behind the same two names, and nothing of
Deeparzak depends on Vercel any more. The Pro plan was not needed.

## What runs where

- `deeparzak-site.service`: `next start` on `127.0.0.1:3211`, user
  `deeparzak-site`, working directory `/opt/deeparzak-site/current` — the one
  symlink a deploy switches. Dependencies once per lock file under
  `/opt/deeparzak-site/deps/`, installed with `--omit=dev --ignore-scripts`.
- `/etc/deeparzak-site/env`, root 0600, through `EnvironmentFile=`.
- Caddy passes `remote.deepflux.space` and `modelswarm.deepflux.space` to it,
  with the caller's name and address on (`header_up Host {host}`,
  `header_up X-Real-IP {remote_host}`), and fetches the Let's Encrypt
  certificates by itself.
- DNS (hosted at Vercel DNS): `remote` is an `A` record to the VM
  (`rec_e3a3949b9d6db17f25c1ac2f`; before, the wildcard answered);
  `modelswarm` was a `CNAME cname.vercel-dns.com.` and is an `A` record to
  the VM (`rec_df97683e261ee2980b3b3f5c`).

## The values the site needs

The platform does not give a stored secret back: eighteen of the nineteen
production values are unreadable for good. So:

- **Read on the VM:** the mailbox store's token (`/etc/hub-store/env`) and
  the database's certificate (`/etc/postgresql/17/main/server.crt`).
- **Made anew:** the database role `deeparzak`'s password (the only user of
  that role is this site); and `MSP_HUB_SEED`, which `lib/context.ts` refuses
  to start without in production. No Deeparzak route signs with that key —
  only the old ModelSwarm catalogs and leases — so nothing had to be told;
  `apps/tracker/keys/hub-public.hex` and its README now name the new public
  half and where the seed lives.
- **The owner's:** the model key (`MODEL_API_KEY`), the one value nobody else
  has. Without it the site works and Arzak's replies do not: the model route
  fails closed. It goes in with `deploy-vm/vm-site-set-model-key.sh`.
- **Left out on purpose:** `ADMIN_TOKEN` (the old ModelSwarm admin routes are
  off), the Upstash pair (the store on the VM is the only one).
- **Two statements of this record were wrong as first written, and one of
  them cost six hours** (corrected 2026-12-27 evening; the app's ADR-033
  has the whole of it):
  - *"`RELAY_*` names (no code reads them)"* — false.
    `app/api/v1/account/relay/ticket/route.ts` reads
    `RELAY_TICKET_PRIVATE_KEY`, `RELAY_URL` and `RELAY_TICKET_KEY_ID`, and
    answers 503 without them, by design. So from the move until 15:18 UTC
    no ticket was issued and the Commander could not connect. A key cannot
    be carried over from Vercel, so the key was made anew on the VM as key
    id 2 (its private half in the env file there, never printed), the relay
    was given its public half, and app 0.22.1 carries it; key id 1 is
    retired.
  - *"`ACCOUNT_SIGNUP_OPEN` (closed, the code's default)"* — the first
    half is true and the second is not the reason: the sign-up route reads
    that name, and website sign-up is closed on the VM only because the
    name is not set. Whether to open it is the owner's.
  - The list of what the server needs had been written from memory of the
    routes. The deploy README now gives the search that derives it, and
    the same search found nothing else missing without a default.
- **Set:** `MODEL_ID` (`deepseek-v4-1-flash-1214`), `DEVICE_AUTO_APPROVE=1`
  (owner's decision of 2026-10-06), and `VERCEL_ENV=production` — a wart:
  `lib/account-database.mjs` still reads that name to know it is in
  production. A host-neutral check should replace it.

## How it went (UTC, 2026-12-27)

| time | what |
|---|---|
| 08:59 | the user, the home and the unit on the VM (`vm-site-scaffold.sh`) |
| 09:07 | the env file (`vm-site-env.sh`); two slips of the script's own stopped it before anything changed |
| 09:09 | release `dfcd521-1` installed, migrations current (0017–0019 "already applied"), landing 200 on the local port |
| 09:12 | the two DNS records |
| 09:13 | Caddy's block; both names answer HTTPS/2 with certificates that verify |
| 09:19 | the caller's name and address passed on |
| 09:23 | the Location correction in Caddy, after the fault below |
| — | `4cfd480`: the download route builds its redirect from the caller's name; the Caddy correction goes with the next release |

## Verified, from outside, by the site's own address

- the landing (65,548 bytes) with "From any browser, too." and "The site is
  four things"; `modelswarm.deepflux.space` serves the same site; a page
  that is not there is 404;
- `/latest.json`: 2,770 bytes, equal to the committed file, version 0.21.0;
- the updater's path end to end: `/api/download/Deeparzak-0.21.0-x64-setup.exe`
  redirects to `https://remote.deepflux.space/download/…`, and the whole file
  downloaded through it — 7,495,901 bytes, sha256 `fb1b51a8…`, the
  manifest's own; ranged GETs answer 206 with the right `Content-Range` (the
  app fetches an installer in six pieces);
- `/api/v1/account/machines`, `/directory`, `/browser/session` answer 401
  without a session; `/remote` answers 200 with its Content-Security-Policy;
- the site reaches the database (the migration runner read its table over
  the pinned connection with the new password) and the mailbox store (a peer
  nobody registered gives the store's own 404, not a 500);
- certificates from Let's Encrypt, valid to 2027-03-27, renewed by Caddy.

**Not verified by me:** a sign-in from the app, a message between two
computers, a browser reaching a computer, and any model call (no key). The
owner tests those.

## The fault the verification found

`/api/download/<file>` redirected the updater to `https://localhost:3211/…`.
The framework builds a request's address from the address the site was
*started* on (`-H 127.0.0.1 -p 3211`), never from the caller's `Host` —
reproduced locally with every forwarding header set. The platform used to do
that part. Caddy corrected the one header from 09:23; `4cfd480` makes the
route read the caller's name itself, and refuses a `Host` that is not a
plain name and a scheme that is not http's.

## Back

- **One release:** point `current` at the release before and restart; the
  three newest are kept.
- **To Vercel:** only once Vercel serves the team again. Remove `remote`'s A
  record (the wildcard answers again), make `modelswarm` a `CNAME` to
  `cname.vercel-dns.com.` again, give Vercel the two values made anew
  (the database password as `ACCOUNT_DATABASE_URL`, the seed as
  `MSP_HUB_SEED`), promote the last deployment there (`tracker-l6vo6qu4a`).
  That deployment's own copy of the old password is dead: the role's
  password changed.

## What this costs, and what it risks

- Nothing more per month: the VM is paid for already (about $3.65). After
  the site: 528 MB of memory available, 1.7 GB of disk free.
- **One machine for everything.** Database, mailbox store, relay, website,
  account server, model route: if the VM is down, all of it is. No content
  network in front; an e2-micro's two shared processors and its monthly
  egress allowance are the ceiling.
- **The names still live at Vercel DNS** (`ns1`/`ns2.vercel-dns.com`). It
  served while the deployments were disabled; it is the last thing of
  Deeparzak that Vercel holds.
- **Rate limits are exact now** (one process counts them), and there is no
  platform timeout on a request; the model route keeps its own 55 s.
- **Computers keep the old address** for as long as their network's name
  cache says so — a quarter of an hour seen on a home router — although
  public resolvers learned the new one within a minute.

## Open, for the owner

1. The owner's other sites are still down on Vercel: OnlyHumans
   (`www.deepflux.space`), the landings, `n38worth.com`. Each moves the same
   way; the VM has room for two or three more Node sites, not six.
2. The names could leave Vercel for a free DNS host, so that nothing of
   Deeparzak is held by a platform that can be disabled.
3. The old staging tracker on the VM (`staging-tracker.service`, 584 MB) is
   from a phase that is over; retiring it frees disk and a little memory.
4. `VERCEL_ENV` as the site's "this is production" switch should become a
   host-neutral check.
