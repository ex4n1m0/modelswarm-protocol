#!/bin/bash
# The Deeparzak site's block in Caddy. Run as root.
# It goes through the shared tool that replaces ONLY this block, found by its
# site line: several people's sessions edit the same Caddyfile on this
# machine, and a block rewritten from an older copy would take the others
# with it. The tool is deploy-vm/caddy-site-block.py, installed once as
# /usr/local/sbin/caddy-site-block (see README.md).
#
# What the site is told, and why: the caller's own name and address — the
# site counts its rate limits per caller, and since 4cfd480 builds the
# updater's download redirect from the caller's name (the framework builds a
# request's address from the address the site was STARTED on).
# No compression on purpose: the model's answers stream, and the installer
# is compressed already.
#
# The access log goes to a file of the service's own, /var/log/caddy/
# deeparzak-site.log (10 MiB, three kept): who asked for what, for the
# account's rate limits and for reading an incident. A block with a file log
# needs the tool as it is since 2026-12-27 (it validates as the service's
# user; README.md, the first trap).
set -euo pipefail
TOOL=/usr/local/sbin/caddy-site-block
[ -x "$TOOL" ] || { echo "not installed: $TOOL (install deploy-vm/caddy-site-block.py there, root, 755)" >&2; exit 1; }
BLOCK="$(mktemp)"
trap 'rm -f "$BLOCK"' EXIT
cat >"$BLOCK" <<'EOF'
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
"$TOOL" "$BLOCK"
