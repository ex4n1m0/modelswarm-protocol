#!/bin/bash
# Puts the owner's model key into the site's env file and restarts the site.
# Run as root. The key comes from standard input - a file with, at most, a
# comment line above it - so that it is never an argument, never printed,
# and never in this repository.
# Usage: vm-site-set-model-key.sh < /path/to/the-key-file
set -euo pipefail
umask 077
ENV_FILE=/etc/deeparzak-site/env

# The first line that is neither empty nor a comment, without the line's end.
KEY="$(awk '!/^[[:space:]]*(#|$)/ { print; exit }' </dev/stdin | tr -d '\r' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
case "$KEY" in
  ''|*[[:space:]]*|*[\"\']*)
    echo "that is not one key: empty, or carrying a space, a quote or a line break" >&2
    exit 1
    ;;
esac
[ "${#KEY}" -ge 16 ] || { echo "that is too short to be a key" >&2; exit 1; }

# The key reaches awk through the environment (readable by root only), not
# through an argument (readable by every local user in the process list).
if grep -q '^MODEL_API_KEY=' "$ENV_FILE"; then
  KEY="$KEY" awk '{ if ($0 ~ /^MODEL_API_KEY=/) print "MODEL_API_KEY=\"" ENVIRON["KEY"] "\""; else print }' "$ENV_FILE" >"$ENV_FILE.new"
  chown root:root "$ENV_FILE.new"
  chmod 600 "$ENV_FILE.new"
  mv -f "$ENV_FILE.new" "$ENV_FILE"
else
  KEY="$KEY" awk '{ print } END { print "MODEL_API_KEY=\"" ENVIRON["KEY"] "\"" }' "$ENV_FILE" >"$ENV_FILE.new"
  chown root:root "$ENV_FILE.new"
  chmod 600 "$ENV_FILE.new"
  mv -f "$ENV_FILE.new" "$ENV_FILE"
fi
unset KEY
echo "model key: put into $ENV_FILE ($(stat -c %a "$ENV_FILE"), $(stat -c %U "$ENV_FILE"))"

systemctl restart deeparzak-site
code=000
for _ in $(seq 1 40); do
  code="$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3211/ || true)"
  [ "$code" = "200" ] && break
  sleep 1
done
echo "landing on 127.0.0.1:3211: HTTP $code; service $(systemctl is-active deeparzak-site)"
echo "Now prove it with a real call from the app: the model route answers only a signed request."
