#!/bin/bash
# The site's block in Caddy, written whole. Run as root, again after
# changing it: the block is replaced, the previous file is kept.
#
# The site is told the caller's own name and address, because it counts its
# rate limits per caller, and - since 4cfd480 - builds the updater's
# download redirect from the caller's name (the framework builds a
# request's address from the address the site was STARTED on; before that
# commit the web server had to correct the Location header).
# No compression on purpose: the model's answers stream, and the installer
# is compressed already.
set -euo pipefail
CF=/etc/caddy/Caddyfile
MARK="# Deeparzak's account server and website, run on this machine"

LINE="$(grep -n -F "$MARK" "$CF" | head -1 | cut -d: -f1 || true)"
cp -a "$CF" "$CF.bak-$(date -u +%Y%m%d-%H%M%S)"
if [ -n "$LINE" ]; then
  head -n "$((LINE - 1))" "$CF" >"$CF.new"
else
  # no block yet: keep the whole file, then a blank line above the block
  cp "$CF" "$CF.new"
  [ -z "$(tail -c1 "$CF")" ] || echo >>"$CF.new"
  echo >>"$CF.new"
fi
cat >>"$CF.new" <<'EOF'
# Deeparzak's account server and website, run on this machine (ADR-048).
remote.deepflux.space, modelswarm.deepflux.space {
    log {
        output file /var/log/caddy/deeparzak-site.log {
            roll_size 10MiB
            roll_keep 3
        }
    }
    reverse_proxy 127.0.0.1:3211 {
        flush_interval -1
        header_up Host {host}
        header_up X-Real-IP {remote_host}
        transport http {
            keepalive 10s
        }
    }
}
EOF
cat "$CF.new" >"$CF"
rm -f "$CF.new"
echo "site block: written (previous file kept as $(ls -1t "$CF".bak-* | head -1))"

caddy validate --config "$CF" --adapter caddyfile 2>&1 | tail -1
systemctl reload caddy
sleep 3
echo "caddy: $(systemctl is-active caddy)"
