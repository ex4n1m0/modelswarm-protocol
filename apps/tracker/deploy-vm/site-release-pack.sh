#!/bin/bash
# Packs one release of the site for the owner's VM, from the tree this
# script sits in (apps/tracker). Run on the machine that has the checkout;
# the production build must be there already (`next build`).
#
# Usage: deploy-vm/site-release-pack.sh <release-name> [output-dir]
#   e.g. deploy-vm/site-release-pack.sh 4cfd480-1
# Prints the tree's commit, whether the tree equals that commit (the
# installer manifest's line endings do not count: they differ in a Windows
# working copy only), the build id, and the tarball's size and checksum.
set -euo pipefail
NAME="${1:?release name}"
APP="$(cd "$(dirname "$0")/.." && pwd)"
OUT="${2:-${TEMP:-/tmp}/deeparzak-site-release}"
mkdir -p "$OUT"
cd "$APP"
[ -f .next/BUILD_ID ] || { echo "no production build here (.next/BUILD_ID): run next build first" >&2; exit 1; }
echo "commit: $(git rev-parse --short HEAD) ($(git rev-parse --abbrev-ref HEAD))"
echo "differs from the commit (the manifest's line endings aside): $(git diff --name-only HEAD -- . ':!public/latest.json' | wc -l) files"
echo "build id: $(cat .next/BUILD_ID)"
# Sources travel with the build: scripts/migrate.mjs reads lib/ and
# migrations/ at deploy time.
tar czf "$OUT/deeparzak-site-$NAME.tgz" \
  --exclude='.next/cache' --exclude='*.tsbuildinfo' \
  package.json package-lock.json next.config.mjs tsconfig.json next-env.d.ts \
  .next public app lib keys migrations migrations-rollback scripts
ls -l "$OUT/deeparzak-site-$NAME.tgz" | awk '{print "tarball:", $5, "bytes"}'
echo "sha256: $(sha256sum "$OUT/deeparzak-site-$NAME.tgz" | cut -d' ' -f1)"
echo "next: upload it with"
echo "  scp -i ~/.ssh/google_compute_engine -o UserKnownHostsFile=~/.ssh/google_compute_known_hosts -o IdentitiesOnly=yes \\"
echo "      $OUT/deeparzak-site-$NAME.tgz <user>@136.67.243.194:/tmp/"
echo "  then, on the VM as root: bash vm-site-deploy.sh $NAME"
