# Deeparzak's site on the owner's machine

Since 2026-12-27 the account server and website (`apps/tracker`) run on the
owner's Google VM `msp-relay` (136.67.243.194), not on Vercel. The why and
the whole record are in
[ADR-048](../../../docs/adr/ADR-048-the-site-runs-on-the-owners-machine.md);
this folder is how it is run.

## Where things are on the VM

| what | where |
|---|---|
| the service | `deeparzak-site.service`, user `deeparzak-site`, listening on `127.0.0.1:3211` only |
| the releases | `/opt/deeparzak-site/releases/<name>`, and `/opt/deeparzak-site/current` — the one symlink the service runs from |
| the dependencies | `/opt/deeparzak-site/deps/<lock-file hash>/node_modules`, installed once per lock file |
| the values the site needs | `/etc/deeparzak-site/env` — root, 0600; **no value of it is ever printed, copied into a repository, or put in a memory** |
| the web server | Caddy, the block for `remote.deepflux.space` and `modelswarm.deepflux.space` in `/etc/caddy/Caddyfile`; its access log is `/var/log/caddy/deeparzak-site.log` |
| the names | `remote` and `modelswarm` are `A` records to the VM, in the domain's DNS (hosted at Vercel DNS) |

The env file holds these names: `ACCOUNT_DATABASE_URL`,
`ACCOUNT_DATABASE_CA_B64`, `DM1_HUB_STORE_URL`, `DM1_HUB_STORE_TOKEN`,
`MODEL_ID`, `MODEL_API_KEY`, `MSP_HUB_SEED`, `DEVICE_AUTO_APPROVE`,
`VERCEL_ENV`, `RELAY_TICKET_PRIVATE_KEY`, `RELAY_URL`,
`RELAY_TICKET_KEY_ID` and — since ADR-053 (2026-12-28) —
`ACCOUNT_SIGNUP_OPEN=1`, which turns website sign-up on under the
invitation policy below. The list is derived, not remembered: search the
site's own code for what it reads —

```
grep -rhoE "process\.env\.[A-Z0-9_]+|\benv\.[A-Z][A-Z0-9_]+|\benv\[[\"'][A-Z0-9_]+[\"']\]|\"[A-Z][A-Z0-9_]{2,}\"" app lib \
  | grep -oE "\b[A-Z][A-Z0-9_]{2,}" | sort -u
```

— and for each name not in the file, read what the code does without it.
(The first form alone is not enough: `lib/account-database.mjs` reads the
certificate's name as `env.ACCOUNT_DATABASE_CA_B64`, through a parameter
called `env`; and the store's names sit in a list of strings. The search
above catches all three — it was run as written before it was put here.)
On 2026-12-27 that search was done after the move, not before: the three
`RELAY_*` names had been left out because a list written from memory said
"no code reads them", the ticket route answered 503 for six hours, and the
Commander could not connect (the app's ADR-033). What is left out on
purpose: `ADMIN_TOKEN` (the admin routes stay off), the Upstash pair and
the optional sign-up knobs. **Sign-up policy (ADR-053, migration 0020):**
with `ACCOUNT_SIGNUP_OPEN=1` the first `ACCOUNT_OPEN_SEATS` accounts (ten
by default, every account counted — the owner's own is one of them) may be
created without a code; from then on `POST /api/v1/account/signup` needs an
unused invitation `inviteCode` (403 `invite_required` / `invite_invalid`).
Every account owns ten single-use codes (`ACCOUNT_INVITES_PER_USER`),
made at its sign-up and, for accounts that predate the table, on the first
look at `GET /api/v1/account/invites`; the dashboard lists them with a
"Copy invite link" (`/?invite=CODE`). The two knobs are optional env
overrides (`ACCOUNT_OPEN_SEATS`, `ACCOUNT_INVITES_PER_USER`). Sign-in and
sign-up forms: the landing's account panel (`/?create=1`, `/?invite=CODE`),
`/account/login`, and `/account` — which carries the invitation codes and
"Change password" (`POST /api/v1/account/password/change`: current password
verified, rule applied, every machine binding and every website session
ended, the cookie cleared — a password change re-keys the account's room,
so each computer signs in again with the new password). Every
other name the code reads has a default or a substitute of its own.

## A release

On the machine with the checkout (the three gates first: `tsc --noEmit`,
`vitest run`, `next build`):

```
deploy-vm/site-release-pack.sh <commit>-<n>            # e.g. deploy-vm/site-release-pack.sh 4cfd480-1
scp -i ~/.ssh/google_compute_engine -o UserKnownHostsFile=~/.ssh/google_compute_known_hosts \
    -o StrictHostKeysChecking=accept-new -o IdentitiesOnly=yes \
    <tarball> <ssh user>@136.67.243.194:/tmp/
```

then on the VM, as root: `bash vm-site-deploy.sh <commit>-<n>` (sent as
base64 in the command, see "Traps"). It unpacks, installs the dependencies
if the lock file changed, runs the database's migrations (idempotent),
switches the symlink, restarts, and waits for the landing. About a minute
the first time, about fifteen seconds after.

The installer manifest (`public/latest.json`) and the installers
(`public/download/`) travel in the tarball: write them and commit them
before packing.

**Prove it from outside**, by name and with the checksum the manifest
names: `curl -L https://remote.deepflux.space/api/download/<installer> |
sha256sum`, the landing's strings, the account routes answering 401 without
a session, `/remote` with its Content-Security-Policy.

**Back one release:** `ln -sfn /opt/deeparzak-site/releases/<previous>
/opt/deeparzak-site/current.new && mv -Tf /opt/deeparzak-site/current.new
/opt/deeparzak-site/current && systemctl restart deeparzak-site`. The three
newest releases are kept.

## The first time, on a fresh VM

As root, in this order:

1. `vm-site-scaffold.sh` — the user, the home, the systemd unit. Starts nothing.
2. `vm-site-env.sh` — writes `/etc/deeparzak-site/env` from what the VM
   already holds (the mailbox store's token, the database's certificate) and
   what it makes anew (the database role's password, the old ModelSwarm
   signing key: its public half goes into `apps/tracker/keys/hub-public.hex`).
   It needs the account database (`ADR-047`) and the hub store
   (`services/hub-store`) to be there already.
3. `vm-site-deploy.sh <name>` with the first tarball.
4. the names in the DNS, then `vm-site-caddy.sh` — Caddy fetches the
   certificates by itself once the names point here.

## The owner's model key

Vercel (and any platform) does not give a stored secret back. The one value
only the owner has is the model key: `vm-site-set-model-key.sh <
<file with the key>` puts it into the env file and restarts. Without it the
site works and Arzak's replies do not (the model route fails closed).

Left out on purpose: `ADMIN_TOKEN` (the old ModelSwarm admin routes are
off) and the Upstash pair (the mailbox store on the VM is the only one).

## Roll back to Vercel

Only once Vercel serves the team again. Restore the two DNS records (remove
`remote`'s A record so the wildcard answers again; `modelswarm` was a
`CNAME cname.vercel-dns.com.`), and give Vercel the values that were made
anew — the database password (in the VM's env file) as `ACCOUNT_DATABASE_URL`,
and the signing key as `MSP_HUB_SEED` — then promote the last deployment
there. Until then, every deployment of that team answers 402.

## The machine is shared

The VM serves more than this site, and more than one person's session edits
it. Three rules keep that safe:

- **The web server's config is edited only through the tool.**
  `caddy-site-block.py`, installed once as root and 755 at
  `/usr/local/sbin/caddy-site-block`, replaces or adds exactly one site
  block, found by its site line, validates the whole config **as the
  service's own user**, and puts the previous file back if the config is
  not valid or the service refuses the reload. Never rewrite `Caddyfile`
  from a copy taken earlier. `vm-site-caddy.sh` uses it for this site; any
  other site's block is a small file given to the tool. A block is removed
  the same way, `caddy-site-block --remove "<site line>"` (the line with
  the addresses, ending in `{`): only that block and the comment above it,
  the same validation first, the previous file put back on any failure. A
  site line that is not in the file removes nothing. **The installed
  copy must be this folder's**: a tool older than 2026-12-27 12:00 UTC
  validates as root and leaves a refused file on disk (the first trap
  below) — install it again with `install -o root -g root -m 755
  caddy-site-block.py /usr/local/sbin/caddy-site-block`.
- **A static site is plain files and no process.** `vm-static-site.sh <name>`
  unpacks `/tmp/site-<name>.tgz` into `/opt/sites/<name>` (root's, read-only
  for others), and a Caddy block with `root * /opt/sites/<name>` and
  `file_server` serves it. That is how n38worth.com moved on 2026-12-27.
- **Room is made from what nobody needs.** `vm-disk-cleanup.sh` clears the
  package cache, caps the journal at 200 MB, drops the npm cache and the
  superseded snap revisions. A service of the owner's is never stopped or
  removed to make room without the owner's word.

Names are moved one record at a time in the domain's DNS; the others' records
are never touched. The CLI's raw call reads a record's id where the table
shows none (the platform's own default records): `MSYS_NO_PATHCONV=1 npx
vercel api "/v5/domains/<domain>/records" --scope timedivision`.

## Traps, each found the hard way

- **A block with a file log is validated as the service's user, or the
  reload is refused.** Validating a config provisions it: the log file is
  opened and created. Validated as root, the file came out owned by root,
  mode 600; the service, running as `caddy`, could not open it, refused
  the reload and went on with its old configuration — while the new file
  stayed on disk, one the service could not have loaded at its next
  start. Found on 2026-12-27 with this site's own access log: every site
  still answered, and nothing said so but the service's journal. Since
  then the tool validates as `caddy`, in the service's environment, and
  puts the previous file back when the reload is refused. If a reload is
  ever refused by hand: read `journalctl -u caddy --since '2 min ago'`,
  and put the previous file back (`Caddyfile.bak-<time>`) before anything
  else.
- **The tool puts the previous file back on ANY failure after it wrote.**
  Its first restore covered a failed validation only; the rehearsal of the
  remove mode (2026-12-27) threw a different error between the write and
  the reload and the changed file stayed on disk. Since then the validate
  and the reload sit in one guard: whatever goes wrong, the file on disk is
  the configuration the service is running.
- **A request's address is the site's start address.** The framework builds
  `req.url` from the address `next start` was given (`-H 127.0.0.1 -p 3211`),
  never from the caller's `Host` — with `-H`, always. Since 4cfd480 the
  download route reads the name itself. Any new route that builds an
  absolute address must do the same.
- **Caddy must pass the caller's name and address on**: `header_up Host
  {host}` and `header_up X-Real-IP {remote_host}`, or every caller counts as
  the web server for the rate limits.
- **The CLI's DNS command takes name, then type**: `vercel dns add
  <domain> <name> A <address>`; removing needs `--confirm-name <record id>`.
  The type in the second place is refused, and nothing changes.
- **`pipefail` and `head`**: a pipeline whose last command stops reading
  ends the script with exit 141 (read a fixed number of bytes instead).
- **Scripts reach the VM as base64 in the command**, then `base64 -d | tr -d
  '\r' | sudo bash` — piping a script through `gcloud compute ssh`'s
  standard input is not reliable from Windows.
- **The env file is root-only**, so what reads it runs as root; the service
  itself gets it through `EnvironmentFile=`.
- **`@noble/ed25519` v2 needs a sha512 injected** before it works
  synchronously (`ed.etc.sha512Sync`), as `lib/crypto.ts` does.
- **Computers keep the old address for as long as their network's name
  cache says so** (a quarter of an hour seen on a home router), although
  public resolvers learn the new one in a minute.
- **`git archive` changes line endings** on Windows (it exports with the
  checkout's conversion): a static site packed that way served 626 bytes
  more than its file. Pack from the files themselves, and prove the served
  bytes equal them.
- **In Git Bash a path argument is rewritten** (`/v5/…` became a Windows
  path): prefix such commands with `MSYS_NO_PATHCONV=1`, or pass whole URLs.
