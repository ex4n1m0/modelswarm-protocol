#!/usr/bin/env python3
"""Puts one site block into Caddy's config, touching nothing else.

Several people's sessions edit /etc/caddy/Caddyfile on this machine. This
tool replaces or adds ONLY the block it is given and never rewrites the rest
of the file from a copy taken earlier.

Usage: caddy-site-block <block-file>
  The block file holds a comment line (for the reader) and then the site
  block, e.g.

      # example.com - what it is
      example.com, www.example.com {
          root * /opt/sites/example
          file_server
      }

  A block is found again by its SITE LINE - the line with the addresses that
  ends with "{" - never by its comment: the comment may change, the address
  is what must be unique. The block from the comment lines above the site
  line down to its closing brace is replaced whole. A site line that is not
  in the file yet is appended at the end. The previous file is kept as
  Caddyfile.bak-<time>. The new config is validated before Caddy is asked
  to reload - as the service's own user, in the service's own environment -
  and the previous file is put back if the config is not valid OR if the
  service refuses the reload.

Usage: caddy-site-block --remove "<site line>"
      removes ONLY the block under that exact site line - the line with the
      addresses, ending with "{" - together with the comment lines above it.
      The same way as above: validated as the service's own user first, the
      previous file put back if the config is not valid or the reload is
      refused, and a copy kept as Caddyfile.bak-<time>. A site line that is
      not in the file removes nothing.

  Why the validation runs as the service's user (found the hard way,
  2026-12-27): validating a config PROVISIONS it. A block with a file log
  has its log file opened and created: validated as root, the file came out
  owned by root, mode 600; the service, running as `caddy`, could not open
  it and refused the reload - while the new file stayed on disk, a config
  the service could not load at its next start. As the service's own user,
  a log file is created the service can open, and anything the service
  could not read fails HERE, before the file is changed for good.

Structural braces are lines that END with "{" and lines that ARE "}":
placeholders such as {host} sit inside a line and are not counted.
"""
import os
import shutil
import subprocess
import sys
import time

CADDYFILE = os.environ.get("CADDYFILE", "/etc/caddy/Caddyfile")
# The service the config belongs to, and the user it runs as: the validation
# is that user's, so what it creates and what it may read are the service's
# own. (Rehearsals on another machine may name others.)
SERVICE = os.environ.get("CADDY_SITE_BLOCK_SERVICE", "caddy")
SERVICE_USER = os.environ.get("CADDY_SITE_BLOCK_USER", "caddy")
# For a rehearsal on a copy: CADDY_SITE_BLOCK_DRY=1 writes nothing and
# reloads nothing, and prints what the file would become.
DRY = os.environ.get("CADDY_SITE_BLOCK_DRY") == "1"


def site_line_of(block):
    for line in block:
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if line.rstrip().endswith("{"):
            return line
    raise SystemExit("the block file has no site line: a line with the addresses, ending with {")


def find_block(lines, site):
    places = [i for i, line in enumerate(lines) if line == site]
    if not places:
        return None
    if len(places) > 1:
        raise SystemExit("that site line is in the file twice already: refusing to touch the file")
    first = places[0]
    start = first
    while start > 0 and lines[start - 1].startswith("#"):
        start -= 1
    depth = 0
    for j in range(first, len(lines)):
        stripped = lines[j].strip()
        if stripped.startswith("#"):
            continue
        if stripped == "}":
            depth -= 1
            if depth == 0:
                return start, j
        elif lines[j].rstrip().endswith("{"):
            depth += 1
    raise SystemExit("the block under that site line never closes: refusing to touch the file")


def validate_as_service(text):
    """Is this config one the service can load? Validates it as the
    service's own user, in the service's own environment, from a copy
    beside the real file (so an `import` of a neighbouring file still
    finds it). Returns (ok, what the validator said)."""
    environment = subprocess.run(["systemctl", "show", SERVICE, "--property=Environment", "--value"],
                                 capture_output=True, text=True).stdout.split()
    environment = [item for item in environment if "=" in item]
    check_file = os.path.join(os.path.dirname(os.path.abspath(CADDYFILE)), ".caddy-site-block-check")
    with open(check_file, "w", encoding="utf-8") as handle:
        handle.write(text)
    try:
        # Readable by the service's user, whatever the umask asked for.
        os.chmod(check_file, 0o644)
        check = subprocess.run(["sudo", "-u", SERVICE_USER, "-H", "env", *environment,
                                "caddy", "validate", "--config", check_file, "--adapter", "caddyfile"],
                               capture_output=True, text=True)
    finally:
        os.remove(check_file)
    said = (check.stderr + check.stdout).strip()
    return check.returncode == 0, said


def main():
    if not DRY and hasattr(os, "geteuid") and os.geteuid() != 0:
        raise SystemExit("run as root")
    remove = len(sys.argv) == 3 and sys.argv[1] == "--remove"
    if not remove and len(sys.argv) != 2:
        raise SystemExit(__doc__)
    with open(CADDYFILE, encoding="utf-8") as handle:
        lines = handle.read().split("\n")

    if remove:
        site = sys.argv[2].rstrip()
        found = find_block(lines, site)
        if found is None:
            raise SystemExit("no block has that site line, so there is nothing to remove: %s" % site)
        start, end = found
        # The blank line that parted the block from the one before it goes too.
        if start > 0 and lines[start - 1] == "":
            start -= 1
        print("removing %d lines: %s" % (end - start + 1, site))
        del lines[start:end + 1]
        what = "removed"
    else:
        with open(sys.argv[1], encoding="utf-8") as handle:
            block = handle.read().replace("\r\n", "\n").rstrip("\n").split("\n")
        if not block[0].startswith("# "):
            raise SystemExit("the first line of the block file must be a comment that names the site")
        site = site_line_of(block)
        found = find_block(lines, site)
        if found is not None and lines[found[0]:found[1] + 1] == block:
            print("block unchanged: %s" % site)
            return
        if found is None:
            while lines and lines[-1] == "":
                lines.pop()
            lines += ["", *block, ""]
            what = "appended"
        else:
            start, end = found
            lines[start:end + 1] = block
            what = "replaced"
    if DRY:
        print("(dry) would be %s; the file would become:" % what)
        print("\n".join(lines))
        return
    backup = "%s.bak-%s" % (CADDYFILE, time.strftime("%Y%m%d-%H%M%S", time.gmtime()))
    shutil.copy2(CADDYFILE, backup)
    with open(CADDYFILE, "w", encoding="utf-8") as handle:
        handle.write("\n".join(lines))

    # From here on the file is changed. Whatever goes wrong - a config the
    # service cannot load, a refused reload, or something nobody foresaw
    # (found 2026-12-27: an unexpected error left the changed file in place)
    # - the previous file goes back, so the file on disk never holds a
    # config the service is not running.
    try:
        ok, said = validate_as_service("\n".join(lines))
        if not ok:
            raise SystemExit("the new config is not one the service can load: the previous file was put back.\n"
                             + said[-600:])
        try:
            subprocess.run(["systemctl", "reload", SERVICE], check=True, capture_output=True, text=True)
        except subprocess.CalledProcessError as err:
            # Refused: the server goes on with the configuration it HAD - and
            # the file must say the same, or its next start would find nothing
            # it can load.
            raise SystemExit("the service refused the reload: the previous file was put back, and the server "
                             "still runs the configuration it had. Its reasons:\n" + (err.stderr or "").strip()[-600:]
                             + "\n(read them with: journalctl -u %s --since '2 min ago')" % SERVICE)
    except BaseException:
        shutil.copy2(backup, CADDYFILE)
        raise
    print("%s: %s (previous file kept as %s)" % (what, site, os.path.basename(backup)))
    print("caddy: %s" % subprocess.run(["systemctl", "is-active", SERVICE], capture_output=True, text=True).stdout.strip())


if __name__ == "__main__":
    main()
