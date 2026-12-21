# Deployment — modelswarm.deepflux.space

Status: **live, production-grade** since 2026-10-05 · Vercel team
`timedivision`, project `tracker` (rename to `modelswarm-tracker` pending,
dashboard setting). Owner-authorized this date ("the domain is
modelswarm.deepflux.space you can create it").

## What exists

| Piece | State |
|---|---|
| Domain | `modelswarm.deepflux.space` added to project; auto-assigned to the latest production deployment |
| DNS | `deepflux.space` is on Vercel nameservers (`ns1/ns2.vercel-dns.com`); subdomain CNAME → `cname.vercel-dns.com` (record `rec_a161ab026428db3317cdaf28`) — created via CLI, no external DNS provider involved |
| TLS | Vercel-managed, verified live (`/api/v1/health` → 200 over HTTPS) |
| App | `apps/tracker` (Next.js); verified live: health (frozen body), signed catalog envelope, 401 on unauthenticated register |
| Preview alias | https://tracker-tau-three.vercel.app (same deployment) |

## Current environment (production-grade since 2026-10-05)

- **Stable `MSP_HUB_SEED` set (production)** — the tracker now signs every
  catalog with the pinned identity; verified live: the catalog signature
  cryptographically verifies against `apps/tracker/keys/hub-public.hex`
  and fails against a wrong key. Rotation procedure: new seed → new env →
  update the pinned file → release → coordinated catalog bump.
- **`ADMIN_TOKEN` set (production)** — admin endpoints active; verified
  live (no token → 403; valid token + invalid body → 400 `invalid_body`).
  Owner holds the token; rotate via `vercel env remove/add` + redeploy.
- **`DATABASE_URL` set (production)** — *what follows is the state until
  2026-12-18; that Neon project was deleted, see "Deeparzak (2026-12-19)"
  below for where the database is now* → Neon Postgres 16, dedicated branch
  `modelswarm` of project `curly-wildflower-86321930` (Vercel-managed Neon
  org — direct project creation is API-restricted; an isolated branch +
  fresh empty `modelswarm` database avoids copy-on-write inheritance from
  the parent project), pooled endpoint, `aws-us-east-1`. Verified live:
  all 22 tables migrated, `schema_migrations`=1, second migrate run a
  no-op, **zero forbidden columns on the production DB** (A2 invariant),
  health 200, catalog signature verifies against the pinned key, admin
  token live. The connection string (contains a password) lives only in
  Vercel env — never in this repo.

## Deeparzak (2026-12-19) — where things are now

The tracker is Deeparzak's site and account server (ADR-020 in the app
repo `remote.deepflux.space`): the landing at `/`, the account API under
`/api/v1/account/*`, the model proxy, and the desktop app's release files
(`public/latest.json` and `public/download/`). The MSP product's own
routes (`/reference`, `/verify`, `/api/v1/*`, `/downloads/latest.json`)
stay as they were.

- **Database.** `DATABASE_URL` (Production) now names the database
  `deeparzak` in Neon project `gentle-base-65643313` (endpoint
  `ep-divine-tree`, aws-us-east-1) — the project the OnlyHumans site
  uses — on its pooled endpoint, with OnlyHumans' own `neondb_owner`
  role. The tracker's tables live in the `deeparzak` database only.
  Why it moved: the previous database was the `modelswarm` branch of Neon
  project `curly-wildflower-86321930` (`neon-red-garden`), deleted on
  2026-12-18 in a billing cleanup — its test accounts went with it. The
  owner chose the OnlyHumans project the next day over a second Neon
  subscription. **Deleting that Neon project, or rotating its password,
  takes Deeparzak's accounts with it** — this note is what a cleanup has
  to find. All sixteen migrations were applied to the empty database
  from a developer machine first (`npm run db:migrate`); the deploy's own
  migration step then finds them applied.
- **Model proxy.** The upstream is chosen by env and read per request:
  `AGENT_UPSTREAM_URL` (https only — anything else is ignored with a log
  line, because the key travels to that URL), `MODEL_ID` (required with a
  custom URL: the route answers 503 `model_not_configured` otherwise,
  before touching the allowance) and `MODEL_API_KEY`.
  **Production since 2026-12-19 (late): GLM on Z.ai** —
  `https://api.z.ai/api/paas/v4/chat/completions`, `glm-5.3-flash`, the
  owner's own Z.ai key (owner: "use this new key with GLM 5.3 Flash").
  Checked against the provider before the switch: a plain answer, a
  function call, an image part (the app's screenshots), a planned shell
  command. It thinks by default and returns `reasoning_content` next to
  `content`; the app reads only `content` and `tool_calls`. Before that —
  and still the code's default — Venice AI, `deepseek-v4-1-flash-uncensored`,
  with the OnlyHumans site's key. Vercel stores the key as a Sensitive
  secret, which cannot be copied between projects through the API.
  `AGENT_DAILY_LIMIT` is unset: 300 agent calls (completions and searches)
  per account per day.
  Added 2026-12-21: `POST /api/v1/account/agent/search` serves the app's
  `web_search` tool, and is offered only while `AGENT_UPSTREAM_URL` is on
  `api.z.ai` — the route calls `https://api.z.ai/api/paas/v4/web_search`
  with that same Z.ai key, at $0.01 a search on the owner's balance. A
  search takes one unit of the same 300-a-day allowance. A call the caller
  abandons keeps its unit; a call that fails — the upstream down, a non-OK
  status, an unreadable body, or the server's own deadline — gives it back.
- **The pause of 2026-12-18.** This project and `remote-signaling` were
  replaced by static "ModelSwarm — Paused" pages in that cleanup. A deploy
  of this branch ends the pause for the tracker, which Deeparzak needs.
  `remote-signaling` stays paused: the Deeparzak app does not use it.
- **`remote.deepflux.space`** moves from the `remote-landing` project to
  this one, so a single address serves the site, the download and the
  app's update manifest (`DEFAULT_MANIFEST_URL` in the app).
  `modelswarm.deepflux.space` stays as this project's other alias.
- **The old installers are not served.** `download/Remote-Desktop-0.15.3-x64-setup.exe`
  (the last Remote Desktop release) and the DeepMulti kit zip were carried
  over on 2026-12-19 for a link on deepflux.space that its owner had
  already removed (`94be553` there). Neither is served since that evening:
  by the pre-ADR-020 design (ADR-010) that installer embeds a provider key,
  so it has no business staying public now that nothing links it. An
  installed 0.15.3 updates through `latest.json` and never needs the file.
  The copies in the app repo's `apps/landing/download/` are the source if
  it ever has to go back.

## To reach production grade (owner actions)

1. ~~Neon database~~ done (branch + fresh database, see above).
2. ~~Stable hub key~~ done (pinned at `apps/tracker/keys/hub-public.hex`).
3. ~~`ADMIN_TOKEN`~~ done.
4. Optional: connect the GitHub repo to the Vercel project for
   push-to-deploy (currently deploys are manual via CLI).
5. Secret-rotation notes (values appeared in chat during setup): rotate
   the Neon API key and/or the DB password after adopting; rotate via
   Neon dashboard + `vercel env` + redeploy. `ADMIN_TOKEN` likewise.

Set env vars with: `cd apps/tracker && vercel env add NAME production` +
redeploy (`vercel deploy --prod`).

## Deploy authentication (permanent, 2026-10-11)

Deploys are non-interactive: a Vercel personal access token is stored in
this machine's user-scope `VERCEL_TOKEN` environment variable (account
`igorcarlier-4674`, team `timedivision`; the token value itself lives only
in the Windows user environment — never in this repo). Any shell running
`vercel deploy --prod --yes` from `apps/tracker/` picks it up
automatically; shells opened before the variable was set can read it via
PowerShell: `[Environment]::GetEnvironmentVariable('VERCEL_TOKEN','User')`.

Two gotchas pinned by experience:

1. **The CLI must be ≥ 63** — the token uses the `vcp_…` format, which
   CLI 59.x rejects as "not valid" (this exact failure happened
   2026-10-11). The global install is upgraded via
   `npm i -g vercel@latest`; keep it current.
2. **Interactive `vercel login` is dead as a mechanism here** — the
   machine-wide login expired between 2026-10-05 and 2026-10-11 (all
   local Vercel projects shared it), which blocked deploys until the
   token existed. Do not regress to login-based deploys.

Rotation: revoke/create at vercel.com/account/settings/tokens, then
re-set the user env var. The current token value appeared in a chat
transcript once (2026-10-11) — rotating it at owner discretion is cheap.

## Boundaries that still hold

- The tracker is and remains **content-blind** (ADR-001): no prompts,
  completions, model files, or HF tokens ever reach it — enforced by
  schema absence, tested in CI.
- Domain/DNS changes beyond this subdomain remain owner-gated per the
  plans' stop rules.
