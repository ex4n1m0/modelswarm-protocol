#!/bin/bash
# Puts one packed release of the site live on the VM. Run as root.
# Usage: vm-site-deploy.sh <release-name>
#   (the tarball is /tmp/deeparzak-site-<release-name>.tgz; it is removed after)
# Prints no value of /etc/deeparzak-site/env.
#
# What it does, in order: unpacks into /opt/deeparzak-site/releases/<name>;
# installs the dependencies once per lock file (shared by releases; nothing
# of theirs is executed at install time); runs the database's migrations
# (idempotent); switches the one symlink the service runs from; restarts;
# waits for the landing; keeps the three newest releases.
set -euo pipefail
NAME="${1:?release name}"
TGZ="/tmp/deeparzak-site-$NAME.tgz"
BASE=/opt/deeparzak-site
D="$BASE/releases/$NAME"
[ -f "$TGZ" ] || { echo "no tarball: $TGZ" >&2; exit 1; }
[ -e "$D" ] && { echo "release exists already: $D" >&2; exit 1; }
install -d -o root -g root -m 755 "$D"
tar xzf "$TGZ" --no-same-owner -C "$D"
rm -f "$TGZ"

# Dependencies: one folder per lock file, installed once, shared by releases.
H="$(sha256sum "$D/package-lock.json" | cut -c1-12)"
DEPS="$BASE/deps/$H"
if [ ! -d "$DEPS/node_modules/next" ]; then
  echo "dependencies: installing for lock $H"
  rm -rf "$DEPS.tmp"
  install -d -o root -g root -m 755 "$DEPS.tmp"
  cp "$D/package.json" "$D/package-lock.json" "$DEPS.tmp/"
  (cd "$DEPS.tmp" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund --loglevel=error </dev/null)
  rm -rf "$DEPS"
  mv "$DEPS.tmp" "$DEPS"
  ls -1dt "$BASE"/deps/*/ 2>/dev/null | tail -n +3 | xargs -r rm -rf
else
  echo "dependencies: already installed for lock $H"
fi
ln -s "$DEPS/node_modules" "$D/node_modules"

# The database's migrations: idempotent, and nothing to do while they are current.
set -a
. /etc/deeparzak-site/env
set +a
echo "migrations: $(cd "$D" && node scripts/migrate.mjs 2>&1 | sed -E 's/[A-Za-z0-9+\/=_-]{28,}/<masked>/g' | tail -3 | tr '\n' ';')"
set +a
unset ACCOUNT_DATABASE_URL ACCOUNT_DATABASE_CA_B64 DM1_HUB_STORE_TOKEN MODEL_API_KEY MSP_HUB_SEED

# The switch: one symlink, replaced whole.
ln -s "$D" "$BASE/.current.new"
mv -Tf "$BASE/.current.new" "$BASE/current"
systemctl enable deeparzak-site >/dev/null 2>&1 || true
systemctl restart deeparzak-site
code=000
for _ in $(seq 1 40); do
  code="$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3211/ || true)"
  [ "$code" = "200" ] && break
  sleep 1
done
echo "landing on 127.0.0.1:3211: HTTP $code"
echo "service: $(systemctl is-active deeparzak-site)"
ls -1dt "$BASE"/releases/*/ | tail -n +4 | xargs -r rm -rf
echo "releases kept: $(ls -1 "$BASE/releases" | tr '\n' ' ')"
echo "disk free: $(df -h / | awk 'NR==2 {print $4}')  memory available: $(free -m | awk 'NR==2 {print $7}') MB"
echo "deployed: $NAME"
