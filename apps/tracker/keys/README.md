# Hub key pinning

`hub-public.hex` is the Ed25519 public key of the production tracker
signing identity (derived from the `MSP_HUB_SEED` secret, which lives only
in the site's own environment: the root-only `/etc/deeparzak-site/env` on
the owner's VM since the site left Vercel on 2026-12-27; Vercel's
environment before). Catalog consumers (nodes) MUST verify
`GET /api/v1/catalog` signatures against this key (canonical-JSON payload
{catalogVersion, generatedAt, profiles}; rules = msp-v1 §2.2). Rotating the
seed requires updating this file, cutting a release, and a coordinated
catalog-version bump — see docs/deployment.md.

The key was made anew with that move: a platform does not give a stored
secret back, so the old seed went with it. No Deeparzak route signs with
this key — only the old ModelSwarm catalogs and leases — so nothing had to
be told.
