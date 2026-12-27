# ADR-050: The owner's other sites on the same machine — n38worth.com and deepflux.space

Status: as first written — n38worth.com **live** on the owner's VM since
2026-12-27; deepflux.space's VM half **installed and proven** the same day,
its switch waiting on a decision of the owner's. **Superseded the same
evening by [ADR-051](ADR-051-three-sites-three-places.md):** deepflux.space
is live on the VM since 15:47 UTC with its installers on Vercel's edge, and
n38worth.com is back on Vercel since 16:10 UTC, its copy on the VM gone. The
OnlyHumans website this record says was being migrated by its own session
was deleted that day by the owner's order.

## The owner's words (2026-12-27)

"Everything down on vercel can be moved to the VM ?" — "If need to upgrade
vercel to pro is ok, we just try to minimise spending" — "1 - the key is
there 2 - move n38worth.com , OnlyHumans , deepflux" — and, on the middle
one: "note that there is a session OnlyHumans working on migrating the
website to the VM already".

## Context

Every deployment of the owner's Vercel team was disabled that morning
(ADR-048). Deeparzak moved first. n38worth.com, the owner's portfolio, is
plain files. deepflux.space, the DeepFlux product site, is plain files, two
installers and four small server functions (`website/api/` of the DeepFlux
repository: a counted download redirect, a presence heartbeat, a room
"phone book", public stats) that talk to Redis through Upstash's REST API.
The OnlyHumans website is another session's, whole: its names, services,
database and folders are never touched from here.

## Decision

1. **Plain files stay plain.** A static site is a folder under
   `/opt/sites/<name>`, root's, read-only to every other user, put there by
   `deploy-vm/vm-static-site.sh` (the folder is replaced whole by one
   rename), and served by Caddy's `file_server`.
2. **A site with server functions keeps its function files byte-identical**
   and gets a small runner that gives them the platform they were written
   against. The four DeepFlux functions still call Upstash's REST API; on the
   VM a 900-line Node process with no dependencies answers those calls from
   a Redis instance of the site's own. The files that hold the hard-won
   behaviour — the download pattern that accepts both brand spellings, the
   `SET … NX` that never clobbles a live room host — are not touched, and
   could go back to Vercel unchanged.
3. **The shared web server's configuration is edited through one tool only**
   (`deploy-vm/caddy-site-block.py`, installed as `caddy-site-block`): it
   replaces one block, found by its site line, validates as the service's own
   user, and puts the previous file back when the service refuses the reload.
4. **A domain's record switches when its owner says so, once money is
   attached.** n38worth.com is a few megabytes and went over on the owner's
   word. deepflux.space serves a 500 MB installer and a 213 MB Android
   package; that is egress, and egress is billed — so everything up to the
   record is built and proven, and the record waits.

## What is there (2026-12-27)

### n38worth.com — live

- `/opt/sites/n38worth`: 22 files, 3.6 MB.
- Caddy: `n38worth.com, www.n38worth.com`, the site's own folder, `encode
  zstd gzip`, `file_server`.
- DNS at Vercel DNS: apex A `rec_7e099ebc2c068416ca1623d2` and www A
  `rec_8fda012c88deebe1b6cd4315` → the VM's address; the apex's old ALIAS
  `rec_129734cbc0cbdf0981b0021b` removed.
- Read from outside: both names answer 200 from the VM's address; a file
  that does not exist, 404.

### deepflux.space — installed, waiting for its record

Everything it needs is on the VM and has been read back there. The source
is the DeepFlux repository's `website/vm/` (commit `27c7cd7`, branch
`android-1.4.13`), whose README carries the layout, the install, how to
release a change, and every check with its result.

- **Static:** `/opt/sites/deepflux`, 23 files, 714 MB — only the site's own
  files (no dotfiles, no `api/`, no `vm/`).
- **A Redis of its own**, `redis-server@deepflux` on `127.0.0.1:6381`: a
  password, 64 MB of data and never evict, append-only (the download counter
  must survive a restart), held to 128 MB by its unit; its own user, its own
  config folder (`root:redis-deepflux`, 0640) and data folder.
- **The runner**, `deepflux-api.service` on `127.0.0.1:8787`: its own user,
  root-owned read-only code, an environment file root 0600 (the token the
  functions send and the Redis password — made on the VM, never printed);
  hardened as the owner's other Node service on that machine is, a syscall
  filter included (`systemd-analyze security`: 2.6 OK); held to 200 MB.
- **What the runner enforces,** beyond what Vercel did: exactly four paths;
  64 KiB bodies; 15 seconds a call, counted from the request's first byte;
  the pipeline token compared in constant time; eight command shapes on
  `df:` keys only, every `SET` made to expire; at most 64 per-file download
  counters a process; and the one environment in which the functions would
  reach the real Upstash refused at start.
- **The site's block** (`website/vm/caddy-block.txt`): `/api/` to the runner
  with a 128 KiB edge limit, everything else static with the old platform's
  cache header; installers never compressed on the fly; HSTS on every
  answer; dotfiles and `api/` never served; and a fallback so a Download
  button still gets its redirect while the runner restarts.

**Verified on the VM:** the suite 92/92 on its Node 20 (and on Node 26
here); the runner's whole contract against its loopback port, from the
repository's own check script — the four functions as the app and the page
call them, nothing else served (the functions' source included), a 70 KB
body refused with the connection closed, a body that never finishes cut off
at 15.0 s with one log line; the thirteen installed files byte-identical to
the repository's; the block valid on the VM's Caddy, as the service's own
user, against a **copy** of the configuration — the live file untouched.

**A finding of that check, closed the same day:** a body that never
finishes, on a path that is no function, got its 404 at once — and then its
connection sat until the runner's idle timeout, 126 s, where the runner's
own comment promised about thirty. Node's request timeout does not end a
connection that has been answered. Since then that 404 says the connection
ends with it, and the server closes it: measured at 0.0 s, after a test
that was red before and green after.

**Not done, on purpose:** the block is not in the live configuration, and
the domain's record is as it was — the apex's ALIAS
`rec_dce5a881ae38cda9d7430b6d` still points at Vercel, where the site is
down. The two go together: no certificate is issued for a name that does
not resolve to the machine.

## Why not

- **Porting the four functions to plain Redis.** They would lose the reason
  they are trusted: every line of them was earned in production, and the
  platform they assume is small enough to reproduce rather than replace.
- **Upstash for the VM too.** The owner's direction is the free tier, and
  the chat mailbox's store had used up Upstash's free monthly requests that
  same day; a Redis instance of 128 MB costs nothing more on a machine that
  is already paid for.
- **One Redis for everything.** A site's data, and its password, are its
  own: neither the account server's Redis nor a website's can read another's
  configuration — the pattern the OnlyHumans session set on that machine.
- **The DNS record switched on my word.** Egress is money, and the three
  ways to serve the installers differ in cost and in moving parts; that is
  the owner's choice (below).

## Back

- **n38worth.com:** remove its block through the tool and put the apex's
  ALIAS back — which serves the site again only once the Vercel team is
  re-enabled.
- **deepflux.space:** `systemctl disable --now deepflux-api
  redis-server@deepflux`; nothing of it is in Caddy or DNS until the switch.
  The functions never changed, so Vercel serves the site again as soon as
  its team is re-enabled and the record points back. The data does not
  follow: clicks counted on the VM stay there.

## Open, for the owner

1. **deepflux.space's switch.** Everything is ready; it is three commands
   and a certificate. The decision is where the installers are served from,
   because of egress — Google's free allowance is 1 GB a month from this
   machine, and each Windows download past it costs about 6 cents, each
   Android one about 2.5:
   - **everything on the VM** — one place, one site; the cost grows with
     downloads (a hundred Windows downloads over the allowance is about
     $6 a month);
   - **the pages on the VM, the installers on a GitHub Release** of
     `ex4n1m0/DeepFlux` — no egress, and the site's download route would
     send people there;
   - **the site back on Vercel** — needs the team re-enabled.
2. **The lifetime download counter starts at zero** on the VM. Upstash still
   holds the old number; carrying it over is one line on the VM once the
   number is read in the Upstash console (only the owner has that login).
3. **No rate limit** on deepflux.space's four routes. Its Redis and its
   memory are bounded; the requests themselves are not, because the app's
   own call rate is not known and a wrong limit would break the app. Measure
   first (a week of the site's access log), then set one.
4. **The names are still served by Vercel's DNS.** Moving them to a free DNS
   host would leave nothing of the owner's in the hands of a platform that
   can be disabled.
5. **At the first certificate issue for deepflux.space:** the block's
   dotfiles rule also covers `/.well-known/`; confirm that the certificate
   was issued anyway (Caddy answers that challenge before the site's routes,
   as far as its documentation goes).

## The switch itself, when it is decided

On the VM, as root, in this order: (1) if the old counter is to be carried,
set `df:dl:total` in the instance (the README's step); (2)
`caddy-site-block <a copy of website/vm/caddy-block.txt>` — it validates and
reloads; (3) the DNS: remove the apex's ALIAS `rec_dce5a881ae38cda9d7430b6d`
and add an A record for the apex → the VM's address (`vercel dns add`, or
in Vercel's dashboard); (4) once the certificate is issued, the README's
"Verify from outside", and the fallback's three checks with the runner
stopped.
