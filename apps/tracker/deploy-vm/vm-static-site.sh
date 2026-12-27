#!/bin/bash
# A static site for Caddy's file_server: /opt/sites/<name>, root's, read-only
# for everyone else. Run as root.
# Usage: vm-static-site.sh <name>   (the tarball is /tmp/site-<name>.tgz)
# The folder is replaced whole; a site being served keeps its files until the
# new folder is in place (one rename).
set -euo pipefail
NAME="${1:?site name}"
TGZ="/tmp/site-$NAME.tgz"
D="/opt/sites/$NAME"
[ -f "$TGZ" ] || { echo "no tarball: $TGZ" >&2; exit 1; }
install -d -o root -g root -m 755 /opt/sites
rm -rf "$D.new"
install -d -o root -g root -m 755 "$D.new"
tar xzf "$TGZ" --no-same-owner -C "$D.new"
rm -f "$TGZ"
chown -R root:root "$D.new"
find "$D.new" -type d -exec chmod 755 {} +
find "$D.new" -type f -exec chmod 644 {} +
if [ -e "$D" ]; then
  rm -rf "$D.old"
  mv "$D" "$D.old"
fi
mv "$D.new" "$D"
rm -rf "$D.old"
echo "site $NAME: $(find "$D" -type f | wc -l) files, $(du -sh "$D" | cut -f1), in $D (root, read-only for others)"
echo "disk free: $(df -h / | awk 'NR==2 {print $4}')"
