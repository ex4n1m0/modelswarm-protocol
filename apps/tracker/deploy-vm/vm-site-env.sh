#!/bin/bash
# Writes /etc/deeparzak-site/env (root, 0600): everything Deeparzak's site
# needs on the VM. Prints no value. Run as root, once.
#
# What has another home on this machine is read from there. The database
# password is made anew (the old one lived only in the old platform's
# environment, which does not give it back). The old ModelSwarm signing key
# is made anew too: no Deeparzak route signs with it. The owner's model key
# is left empty here - the owner supplies it (see README.md).
# A second run changes nothing.
set -euo pipefail
umask 077
ENV_FILE=/etc/deeparzak-site/env

if [ -s "$ENV_FILE" ]; then
  echo "env file already there: not touched"
  exit 0
fi

# Twenty bytes of randomness as forty hex characters: only characters a
# database address carries as they are (read exactly 20 bytes, so no pipe
# closes early under pipefail).
PW="$(od -An -tx1 -N20 /dev/urandom | tr -d ' \n')"
[ "${#PW}" -eq 40 ] || { echo "could not make a password" >&2; exit 1; }
sudo -u postgres psql -v ON_ERROR_STOP=1 -q -c "ALTER ROLE deeparzak WITH PASSWORD '$PW';" </dev/null >/dev/null
echo "database password: made anew for the role deeparzak"

CA="$(base64 -w0 /etc/postgresql/17/main/server.crt)"
HUB_TOKEN="$(sed -n 's/^HUB_STORE_TOKEN=//p' /etc/hub-store/env | head -1 | tr -d '\r' | sed -e 's/^"//' -e 's/"$//')"
[ -n "$HUB_TOKEN" ] || { echo "no HUB_STORE_TOKEN in /etc/hub-store/env" >&2; exit 1; }
SEED="$(openssl rand -hex 32)"

{
  printf '# Deeparzak account server and website on the VM. Root only. No value is ever printed.\n'
  printf 'ACCOUNT_DATABASE_URL="postgresql://deeparzak:%s@db.deepflux.space:5432/deeparzak"\n' "$PW"
  printf 'ACCOUNT_DATABASE_CA_B64="%s"\n' "$CA"
  printf 'DM1_HUB_STORE_URL="https://hub.deepflux.space"\n'
  printf 'DM1_HUB_STORE_TOKEN="%s"\n' "$HUB_TOKEN"
  printf 'MODEL_ID="deepseek-v4-1-flash-1214"\n'
  printf '# The owner'"'"'s Venice key. Only the owner has it.\n'
  printf 'MODEL_API_KEY=""\n'
  printf '# Signs the old ModelSwarm catalogs only. Made anew for the VM: its public half is keys/hub-public.hex.\n'
  printf 'MSP_HUB_SEED="%s"\n' "$SEED"
  printf 'DEVICE_AUTO_APPROVE="1"\n'
  printf '# The site'"'"'s own "this is production" switch still reads this name (lib/account-database.mjs).\n'
  printf 'VERCEL_ENV="production"\n'
} >"$ENV_FILE"
chown root:root "$ENV_FILE"
chmod 600 "$ENV_FILE"

echo "env written: $(grep -c '=' "$ENV_FILE") lines, $(wc -c <"$ENV_FILE") bytes, mode $(stat -c %a "$ENV_FILE"), owner $(stat -c %U "$ENV_FILE")"
echo "names: $(grep -oE '^[A-Z0-9_]+=' "$ENV_FILE" | tr -d '=' | tr '\n' ' ')"
