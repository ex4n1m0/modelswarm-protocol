#!/bin/bash
# Makes room on the VM's small disk with things nobody needs: downloaded
# package files, old journal entries beyond a cap, the npm cache of the site
# installs, and superseded snap revisions. Touches no service, no site, no
# database. Also caps the journal so logs cannot fill the disk again.
set -uo pipefail
before="$(df --output=avail -m / | awk 'NR==2 {print $1}')"
echo "--- before: ${before} MB free"

apt-get clean
echo "apt cache: $(du -sh /var/cache/apt 2>/dev/null | cut -f1)"

journalctl --vacuum-size=150M --vacuum-time=30d 2>&1 | tail -1 | cut -c1-120
install -d -m 755 /etc/systemd/journald.conf.d
if [ ! -e /etc/systemd/journald.conf.d/disk-cap.conf ]; then
  printf '# The disk is small and shared by several services: logs stop here.\n[Journal]\nSystemMaxUse=200M\n' >/etc/systemd/journald.conf.d/disk-cap.conf
  systemctl restart systemd-journald
  echo "journal: capped at 200 MB (new drop-in /etc/systemd/journald.conf.d/disk-cap.conf)"
else
  echo "journal: cap already there"
fi
echo "journal now: $(journalctl --disk-usage 2>/dev/null | tail -1 | sed -E 's/.*take up //')"

if [ -d /root/.npm ]; then
  npm cache clean --force >/dev/null 2>&1 || true
  echo "npm cache (root): $(du -sh /root/.npm 2>/dev/null | cut -f1 || echo gone)"
fi

snap list --all 2>/dev/null | awk '/disabled/{print $1, $3}' | while read -r name rev; do
  snap remove "$name" --revision="$rev" >/dev/null 2>&1 && echo "snap: removed old revision $name $rev" || echo "snap: could not remove $name $rev"
done
echo "snapd now: $(du -sh /var/lib/snapd 2>/dev/null | cut -f1)"

after="$(df --output=avail -m / | awk 'NR==2 {print $1}')"
echo "--- after: ${after} MB free ($((after - before)) MB made)"
