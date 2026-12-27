#!/bin/bash
# The VM's side of Deeparzak's site, the part that is made once: a user of
# its own, a home, a folder for the env file, and a systemd unit. Adds
# nothing to Caddy (vm-site-caddy.sh does) and starts nothing (vm-site-deploy.sh
# does). Run as root. Idempotent: a second run changes nothing that is right.
set -euo pipefail

USER_NAME=deeparzak-site
HOME_DIR=/opt/deeparzak-site
UNIT=/etc/systemd/system/deeparzak-site.service

if ! id "$USER_NAME" >/dev/null 2>&1; then
  useradd --system --home-dir "$HOME_DIR" --shell /usr/sbin/nologin "$USER_NAME"
  echo "user made: $USER_NAME"
else
  echo "user there: $USER_NAME"
fi

install -d -o root -g root -m 755 "$HOME_DIR" "$HOME_DIR/releases"
install -d -o root -g root -m 750 /etc/deeparzak-site

if [ -e "$UNIT" ]; then
  echo "unit there: $UNIT (not replaced)"
else
  cat >"$UNIT" <<'UNIT'
[Unit]
Description=Deeparzak account server and website (remote.deepflux.space)
After=network.target postgresql@17-main.service
Wants=network.target

[Service]
User=deeparzak-site
Group=deeparzak-site
WorkingDirectory=/opt/deeparzak-site/current
EnvironmentFile=/etc/deeparzak-site/env
Environment=NODE_ENV=production
ExecStart=/usr/bin/node node_modules/next/dist/bin/next start -p 3211 -H 127.0.0.1
Restart=always
RestartSec=3
# The site writes nothing of its own: every page and route is either built
# ahead or answered from the database.
NoNewPrivileges=true
ProtectSystem=full
ProtectHome=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
UNIT
  chmod 644 "$UNIT"
  echo "unit written: $UNIT"
fi

systemctl daemon-reload
echo "--- state"
id "$USER_NAME" | cut -c1-120
ls -ld "$HOME_DIR" "$HOME_DIR/releases" /etc/deeparzak-site | cut -c1-110
echo "scaffold done"
