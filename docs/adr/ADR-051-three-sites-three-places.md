# ADR-051: Three sites, three places — the reorganisation of 2026-12-27 and 2026-12-28

Status: **live.** `remote.deepflux.space` on the owner's VM since 2026-12-27
09:13 UTC (ADR-048); `deepflux.space` on the VM since 2026-12-27 15:47 UTC,
its two installers on Vercel's edge; `n38worth.com` on Vercel's edge since
2026-12-27 16:10 UTC. The OnlyHumans website and Solaris are deleted
everywhere. Follows ADR-048 and ADR-050, whose "open for the owner" items
this record settles.

## The owner's words (2026-12-27)

> "i have turned on vercel pro, see what can be used from there, also i want
> to remove OnlyHumans https://onlyhumans.deepflux.space/ and
> https://solaris.deepflux.space/ from everywhere, delete these projects,
> update my portfolio page https://n38worth.com/ also remove the retired
> projects"

> "so this needs to be fully reorganised, knowing what was migrated to the VM
> and deleting the onlyhumans and solaris projects, but we need to keep the
> onluhumans protocol working on deep arzak"

> "https://deepflux.space/deepflux/ will continue online, and
> https://remote.deepflux.space/ will continue online, i know they are hosted
> on the VM, so vercel can be used to support if needed within the budget,
> everything else need to be cleaned to avoid useless costs"

> "yes to recap, i will have 3 websites online after the organization, 1 -
> https://n38worth.com/ , 2 - https://remote.deepflux.space/ and 3 -
> https://deepflux.space/deepflux/ , and for this we have the VM, Vercel Pro
> and Github Pro" — "the idea is to use the resources from all without going
> over their included budgets" — "also get the best cost effective
> performance"

One premise in those words was not yet true when they were written:
`deepflux.space` was still served by Vercel. It is on the VM since that
evening.

## Where each thing lives now

| What | Where | Why there |
|---|---|---|
| Deeparzak's account server, website and model route (`remote.deepflux.space`, `modelswarm.deepflux.space`) | VM, `deeparzak-site` (ADR-048) | The tracker project answered 608,000 function invocations in 30 days on Vercel, most of them the apps' polling; on the VM they cost no requests. |
| Deeparzak's chat mailbox store (`hub.deepflux.space`), its Redis, and the account database (Postgres on the VM, reached as `db.deepflux.space`) | VM | ADR-048 and the hub-store record. |
| The Commander's relay (`relay.deepflux.space`) | VM | Unchanged. Its ticket key is id 2 since 15:18 UTC (the app's ADR-033). |
| DeepFlux's pages and its four functions with their counters (`deepflux.space`) | VM, `deepflux-api` + a static root | Small pages; the functions write into a Redis on the VM. |
| DeepFlux's two installers (500 MB and 213 MB) | Vercel's edge, `dl.deepflux.space` | The site counts about 120 downloads a month — some 60 GB. The VM's included traffic is 1 GB a month. |
| The portfolio (`n38worth.com`, `www`) | Vercel's edge, project `n38worth-sunset` | A static page: served from the edge is the fastest there is, it uses no function, and it takes a service's worth of room and traffic off the VM. |
| The OnlyHumans website and Solaris | Deleted | The owner's order. Vercel projects, the VM's services, databases, users, folders, the web server block, the DNS record. |
| The OnlyHumans chat protocol inside Deeparzak | Kept, untouched | The owner's order. It is the app's crate `onlyhumans-core`, the site's `/api/hub/*`, the VM's `hub-store` and its Redis — none of it belonged to the website. Verified in use after the removal: the owner's machines made heartbeat, directory, inbox, room and presence calls, all answered 200. |

On the VM, after all of it: `deeparzak-site`, `hub-store`, `redis-server`,
`postgresql@17-main` (the databases `deeparzak` and `postgres`),
`deeparzak-relay`, `deepflux-api`, `redis-server@deepflux`, `caddy` — and the
owner's own `msp-relay`, `signaling`, `staging-tracker`. 2.2 GB of disk free.

## The budgets, as read on 2026-12-27

**Vercel Pro** (Vercel's pricing pages): $20 a month, which includes a $20
usage credit and the lowest Flat Rate CDN tier — 1 TB of transfer and 1
million CDN requests a month. Past the credit: transfer $0.15–$0.35 a GB,
CDN requests $2–$3.20 a million, function invocations $0.60 a million,
builds from $0.0035 a CPU-minute, Observability Plus $1.20 a million events.

What the team actually accrued in the 30 days before 2026-12-27
(`vercel billing usage`, before credits):

| Project | Accrued | What it was |
|---|---|---|
| `remote-signaling` | $24.84 | an always-on function's memory $10.88; 8.69 million observability events $10.43; 604,000 invocations $0.36 |
| Pro licence | $19.81 | |
| `tracker` | $8.47 | builds 1,350 minutes $4.73; observability events $2.17; 608,000 invocations $0.36 |
| `only-humans` | $6.53 | builds $6.41 |
| `deep-flux` | $1.73 | builds $1.68; 32.49 GB of transfer: $0.00 |
| `n38worth-sunset` | $0.43 | builds |

So the bill was never the bandwidth. After this reorganisation the tracker
and OnlyHumans are off Vercel, and what is left (`deep-flux`'s and the
portfolio's occasional builds, the installers' transfer) is cents a day
inside the credit: the Pro fee, and nothing on top.

Read again on 2026-12-27 at 16:40 UTC, by window, because the 30-day sum
misleads about what is still being spent. `remote-signaling`: $24.84 in
30 days, $2.27 of it in the last 14 and $0.11 in the last 7 — $0.10 of
that one 30-minute build; its cost fell before December 20 (216 invocations
in the last 7 days), so it is idle now. `tracker`: $6.53 in the last 7
days, $0.78 in the last 2, and nothing more since the names moved to the
VM. The whole team in the last 2 days: $2.17, of which $1.29 the Pro
licence.

**GitHub.** The owner wrote "i have github pro". The account's own billing
page, read that evening through the signed-in browser, lists the plan as
**GitHub Free** and **Copilot Pro** at $10 a month — GitHub Pro is a
separate product and is not what is active (the pricing page read the same
evening lists Free at $0, Team at $4 a user and Enterprise; Pro's own price
was not on a page that was read, so it is not quoted here). This month's
metered usage: $13.99 gross, $13.99 discounted (modelswarm-protocol $6.88,
remote.deepflux.space $4.19, DeepFlux $2.53, OnlyHumans $0.36). What GitHub
can do for these sites either way: Actions for the gates, already in use;
Releases as a place for installers — free, each file under 2 GiB, no limit
on bandwidth — not needed while Vercel's terabyte holds them.

**The VM.** Its included traffic is 1 GB a month; billing is enabled on the
project, and traffic past it is about $0.12 a GB. Measured: 1,433 MB sent in
70 days up to that evening; the Deeparzak site answers about 0.4 MB an hour
for one polling machine (the machine list, 2.8 KB every 30 seconds, is
about 240 MB a month per machine) plus whatever pages and installers are
fetched. With the DeepFlux installers off the VM, its traffic should be
about 1–2 GB a month: at or a little past the allowance, which is cents.

## What was done, and how each part was verified

1. **OnlyHumans and Solaris deleted.** A backup first
   (`_backups/onlyhumans-solaris-removal-2026-12-27/` on the owner's
   machine: both databases, the Redis folder, the config and units, the
   sources; the tarball's checksum read on both sides). Then the Vercel
   project `only-humans` (the CLI's person-approved form), the VM's
   `hub-store-oh` and `redis-server@oh`, their units, users and folders, the
   databases `chat` and `chat_preview` with their role and access lines, the
   nightly job, the web server block (through the tool's new remove mode),
   the DNS record `oh-hub`. Verified: both names answer 404; Deeparzak's own
   chat path answers, and the owner's machines use it.
2. **The database port closed to the public.** The firewall rule
   `msp-postgres-tcp5432` had been open to every address; the site reaches
   the database through the machine's own external address, so the rule was
   narrowed to that one address (updated by name, nothing replaced). The
   site restarted, its connection re-opened, the port answers nothing from
   outside.
3. **The Commander's ticket key.** Found on the way: the ticket route had
   answered 503 since the morning's move, and the Commander could not
   connect. The whole of it is the app's ADR-033: key id 2 made on the VM,
   app 0.22.1, site release `d56ec6a-1`, verified from outside. **The owner
   orders the machines to update; until one has 0.22.1 it cannot use the
   Commander.** As of 2026-12-27 16:40 UTC no machine had: the site's
   access log held seven fetches of the 0.22.1 installer, all the
   release's own checks, and no app had read the manifest since that log
   began at 11:53 UTC. An app looks for a new version at its start and
   then every 24 hours, and a person presses Update (the app's ADR-008) —
   or another machine orders it.
4. **deepflux.space onto the VM.** `dl.deepflux.space` given to the DeepFlux
   project's production deployment — the one that already held the files, so
   nothing was uploaded or built — and proven: both installers 200 with
   their lengths, range requests 206 at about 12 MB/s. The two blocks (the
   apex; `www` as one permanent redirect to it) validated on a copy, put in
   through the tool; the lifetime download counter carried over by hand
   (553); the names switched (apex A `rec_69c1b1694a753a80e46fa8b1`, www A
   `rec_ab4920dd121b8f2af1a6fda5`, dl CNAME `rec_8b55be20e70fa5a1852e0373`);
   both certificates issued by Let's Encrypt minutes later. Verified from
   outside with the names pinned to the VM: every page, every rule of the
   API, the whole download chain in one request (counted on the VM, 206 from
   the edge, two redirects), the fallback with the runner stopped, the
   dotfile guard with a probe in place. The installers then left the VM
   (disk free 1.5 → 2.1 GB). The DeepFlux repository has the blocks and the
   record: `website/vm`, commit `e22f89c`.
5. **The portfolio.** SOLARIS's and OnlyHumans's cards, links and words out;
   three products numbered 1.1–1.3; two stale facts corrected (Deeparzak's
   per-machine switch is gone since 0.21.0 and the account opens in any
   browser since 0.22.0; DeepFlux is for Windows and Android — Linux left
   its site on 2026-12-13). English and Chinese. Viewed in a browser in
   both languages before it went out. Deployed from the folder with
   `vercel deploy --prod` — the way the live deployment had been made — and
   verified through the production name: the page byte-identical to the
   commit, the local environment file and every private path 404. The two
   DNS records of the morning removed, so the platform's own answer for the
   names is Vercel's again; the copy on the VM (its block and its folder)
   removed. Commit `143d6f6` in the portfolio's folder, on GitHub as the
   branch `portfolio-live`.
6. **The catch-all record** `*` of deepflux.space removed: every name in use
   has a record of its own. (Vercel's name servers still answer the retired
   names with Vercel's own address: that is the platform's behaviour for a
   domain registered with it, not a record. They lead to its "not found".)

## Decisions taken by default, and how to undo each

- **DeepFlux's pages on the VM, as the owner's words assumed.** To put the
  site back on Vercel: remove the apex and www records; Vercel's own
  default records answer again (`website/vm/README.md`, "Going back to
  Vercel").
- **The installers on Vercel's edge under a name of their own.** To serve
  them from somewhere else, one line of the site block names the other
  place.
- **The portfolio on Vercel's edge.** To have the VM serve it again, the
  morning's two records go back (`vm-static-site.sh` has the files' way).
- **`www.deepflux.space` redirects to the apex**, as Vercel answered it by
  default.
- **The portfolio's GitHub `main` was not touched.** It is a snapshot from
  October with a history unrelated to the folder's, and Vercel deploys that
  branch: a push to it would put the October page live. The folder's whole
  history is on the branch `portfolio-live` instead.

## Open, for the owner

Each of these deletes or changes something of the owner's that was not
named, or is a choice between options; none was done — until 2026-12-28,
when the owner answered "do all recommended" to the seven items put to
them: 1–4 and 6 are done and 5 is one step from done (*Done on the
owner's word*, below). Items 7–12 stay theirs.

1. **The Vercel project `remote-signaling`** — idle since about December
   20, so on Pro its deletion saves nothing today. It matters for item 12:
   it is the one always-on function left on the team, and an always-on
   function is what ran up 1,256 GB-hours in December's cycle (the old
   DeepMulti kits polled it every 2.5 seconds). The app's code
   (`apps/desktop/src-tauri/src`) names no signaling address any more
   (ADR-020); what called it 216 times in the last 7 days was not looked
   up. A `signaling` service of the owner's own also runs on the VM.
2. **The Vercel project `tracker`** — no longer in the path. Its environment
   still holds the owner's model key, the retired ticket key and a dead
   database password; a stale production deployment is still aliased to
   `remote.deepflux.space` and `modelswarm.deepflux.space`. Delete it, or
   take the key and the two names out.
3. **The Vercel project `remote-landing`** — no domain, nothing served.
4. **On the VM: `staging-tracker` (584 MB) and `signaling`** — the owner's
   services, left running.
5. **The GitHub repository `ex4n1m0/OnlyHumans`** and the three local
   folders (`OnlyHumans-app`, `OnlyHumans-main`, `Solaris`) — backed up,
   not deleted.
6. **The Neon project** — in the owner's console.
7. **Website sign-up is closed** (`ACCOUNT_SIGNUP_OPEN` not set on the VM).
   One line in the env file and a restart opens it.
8. **The GitHub plan** is Free with Copilot Pro, not Pro — if Pro's larger
   allowances were what was meant, that is a plan to buy, not one that is
   on.
9. **The portfolio's GitHub `main`.** To make it match the folder needs a
   push that replaces that branch's history — the owner's word.
10. **A spend amount on Vercel.** The team's on-demand usage is allowed up
    to $200 a cycle by default. A lower amount keeps "within the included
    budget" true even if something misbehaves.
11. **The VM's monthly traffic** is expected at about 1–2 GB against 1 GB
    included. A week's reading of `/sys/class/net/ens4/statistics/tx_bytes`
    says whether it is over, and by how much (cents a GB).
12. **The plan itself.** On Pro the team now costs the $20 fee and cents.
    The free Hobby plan is within reach again — read on
    `vercel.com/docs/plans/hobby` on 2026-12-27: 100 GB of transfer a
    month (32.49 GB measured in the last 30), 1,000,000 function requests,
    360 GB-hours of provisioned memory, 1,000,000 CDN requests; and when
    an allowance is exceeded, in most cases the feature waits 30 days —
    the team's deployments were disabled within hours the last time it
    was on Hobby, on December 27. Two conditions: `remote-signaling` gone
    (item 1), and the installers' transfer kept under 100 GB (a GitHub
    Release is the free place if it grows; *Releases*, above). Not on the
    page that was read: build minutes, and the plan's terms. The owner
    turned Pro on themselves that evening, so this is stated, not done.

## Done on the owner's word (2026-12-28)

The owner answered "3 machines on 0.22.1, do all recommended". Read on the
server first: three complete downloads of the 0.22.1 installer by the
app's own updater, three machines at 0.22.1 (HP LAPTOP, IGOR, LEG), and
all three through the relay's handshake at 17:15 UTC on December 27 — the
new key is accepted by the apps. CRISTINNA is still on 0.18.0 and has
been offline since December 25; it needs the update when it is back.

1. **The Vercel projects `remote-landing`, `remote-signaling` and
   `tracker` deleted** (`vercel project delete <name> --confirm-name <name>
   --scope timedivision`). After each deletion the zone's records were
   compared with the list taken before: identical, all ten. The dead
   record `signaling` (its project gone) was removed; nine remain. Every
   name was checked from outside afterwards. The team holds two projects
   now: `n38worth-sunset` and `deep-flux`.
2. **On the VM, `staging-tracker` and `signaling` stopped and disabled**
   (`systemctl disable --now`). Their files, the one web server block and
   the one record stay, so `systemctl enable --now` brings them back;
   `staging-tracker.deepflux.space` answers 502 while its block is in
   place. Ports 3210 and 38016 are free; 468 MB of memory available
   (411 before).
3. **The two Neon stores deleted** — not from Neon's console, which says
   "To delete this project, use the Neon Postgres integration in Vercel",
   but with `vercel integration resource delete onlyhumans-chat-prod
   --disconnect-all --yes --scope timedivision` and the same for
   `onlyhumans-chat`. The console's project list is empty. Its page says
   the plan is Free and the subscription is managed in Vercel. What went
   with them: the `deeparzak` database as it stood before the move of
   December 27 (the VM has carried the live one since, with a nightly
   dump at 03:17 UTC), and an empty `neondb`.
4. **The GitHub repository `ex4n1m0/OnlyHumans` — one step from done.** A
   mirror was saved first, with every branch and tag, and a bundle of the
   local `app` branch, which held one commit GitHub never saw (both in
   `_backups/onlyhumans-solaris-removal-2026-12-27/github-OnlyHumans/`).
   The deletion was walked through to GitHub's last gate, which asks for
   the owner's own verification code; the page is left open for them.
5. **The three local folders.** `Solaris` moved whole into the backup.
   `OnlyHumans-app` and `OnlyHumans-main` are held open by the session
   that has them as its working folders — a move is refused — so a
   complete copy of each was taken instead (789 and 94 files; the
   copier's own "nothing left" check says so), and the two originals stay
   in Documents until they are deleted from outside that session.

6. **The nine marketplace stores deleted**, on the owner's next word
   ("delete all not in use"), each read before it went:
   - `remote-signaling-redis` (Upstash, plan "Pay As You Go") — nothing
     connected to it, nothing calling it; Upstash's console showed about
     31 million commands and $62.37 for the current period.
   - `upstash-kv-cyan-flask` (Upstash, Free), attached to `deep-flux` and
     quiet since 15:06 UTC on December 27, forty minutes before that site
     moved. Its 94 per-file download counts and the lifetime total (556)
     were read through the console first and are kept in the DeepFlux
     repository (`website/vm/upstash-counters-2026-12-28.txt`, commit
     `62cffc7`); the project was disconnected, which took its five store
     variables off.
   - Seven Vercel Blob stores of old projects (`networth-avatars` ×5,
     `socialgames-blob` ×2) — each empty and connected to nothing; each
     deleted in the dashboard with two typed confirmations, because
     `vercel storage delete` will not run without an interactive
     terminal.

   Read back: `vercel storage list --scope timedivision` answers "No
   storage resources found", and every site was checked from outside
   afterwards. Not known from here: whether Upstash's reading for the
   current period comes as one more line on a later invoice — the last
   two came on December 2 and 10.

7. **Token Pass unsubscribed.** The open invoice's second line ("Token
   Pass Base", $5.00) is a subscription the owner had not set up ("I did
   not set up Token Pass"). What it is, by Vercel's page
   (`vercel.com/docs/ai-gateway/token-pass`, read 2026-12-28): $5 a month
   per team for an allowance on a set of open-weight models, used through
   Vercel's AI Gateway. Nothing of this team's goes through that gateway —
   its usage there reads zero, and Deeparzak's model calls go from the VM
   straight to Venice — so it was cancelled on the owner's word. The page
   then read "Token Pass ends Jan 27, 2027. Your subscription will not
   renew." The $5 already on the invoice stays (Vercel: the cancellation
   takes effect at the end of the billing period, no refund). When and
   how it was turned on was not found.

## Traps met, each written where it belongs

- A validator says a configuration loads, not what it does: the DeepFlux
  dotfile guard had passed `caddy validate` and matched nothing
  (`website/vm/README.md`, "Traps met").
- Right after a record changes, the checking machine's own resolver may
  still answer the old address, and every check "passes" against the old
  platform (same place).
- Every counted download of a check is in the public number (same place).
- A whole-page capture of a page that reveals its sections on scroll shows
  the first screen over and over; look at it by scrolling.
- A list of what a server needs, written from memory, left out three names
  (ADR-048; the deploy README now gives the search that derives it).
- A 30-day total read as a running cost: `remote-signaling` looked like
  half the bill and had been idle for a week — read usage by window before
  calling anything a saving.
- A database made through Vercel's marketplace is not deleted from the
  provider's console: Neon's page says so in as many words, and
  `vercel integration resource delete` is the way. `vercel storage list`
  shows every store a team still has — read it before saying nothing is
  left. `vercel storage delete` is not a way from a script: it wants an
  interactive terminal and refuses every other kind.
- In the in-app browser, a styled click on a dialog's button times out
  while the button is visible and enabled: a page-side click advances the
  step, and real key presses are what a typed confirmation accepts.
  GitHub's last gate for a destructive action is a code only the owner
  has — walk to it, leave the page, say so. A page of the Vercel dashboard
  can also stay blank there: the tab is never painted, so whatever waits
  for an animation frame waits for good. What counts is what was read
  back from the page after it rendered, never that a click was sent.
- A folder that is a working folder of the running session is held open:
  it cannot be moved, so copy it, prove the copy with the copier's own
  "nothing left" mode, and say the original is still there.
