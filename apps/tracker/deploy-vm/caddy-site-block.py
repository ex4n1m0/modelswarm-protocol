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
  to reload, and the previous file is put back if it is not valid.

Structural braces are lines that END with "{" and lines that ARE "}":
placeholders such as {host} sit inside a line and are not counted.
"""
import os
import shutil
import subprocess
import sys
import time

CADDYFILE = os.environ.get("CADDYFILE", "/etc/caddy/Caddyfile")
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


def main():
    if not DRY and hasattr(os, "geteuid") and os.geteuid() != 0:
        raise SystemExit("run as root")
    if len(sys.argv) != 2:
        raise SystemExit(__doc__)
    with open(sys.argv[1], encoding="utf-8") as handle:
        block = handle.read().replace("\r\n", "\n").rstrip("\n").split("\n")
    if not block[0].startswith("# "):
        raise SystemExit("the first line of the block file must be a comment that names the site")
    site = site_line_of(block)
    with open(CADDYFILE, encoding="utf-8") as handle:
        lines = handle.read().split("\n")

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

    check = subprocess.run(["caddy", "validate", "--config", CADDYFILE, "--adapter", "caddyfile"],
                           capture_output=True, text=True)
    if check.returncode != 0:
        shutil.copy2(backup, CADDYFILE)
        raise SystemExit("the new config is not valid: the previous file was put back.\n" + check.stderr[-600:])
    subprocess.run(["systemctl", "reload", "caddy"], check=True)
    print("%s: %s (previous file kept as %s)" % (what, site, os.path.basename(backup)))
    print("caddy: %s" % subprocess.run(["systemctl", "is-active", "caddy"], capture_output=True, text=True).stdout.strip())


if __name__ == "__main__":
    main()
