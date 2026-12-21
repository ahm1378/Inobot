#!/bin/bash
# Install only the CLI executable; never copy a developer's settings or sessions.
set -euo pipefail
cd "$(dirname "$0")"
base=/opt/hamrah/agy-account
cli=${1:-/var/lib/hamrah-agy/.local/bin/agy}
test -x "$cli" && test -f "$cli" && test ! -L "$cli"
test -x /opt/hamrah/agy-runtime/node && test -x /opt/hamrah/agy-runtime/qemu-x86_64
install -d -o root -g root -m 755 "$base"
install -o root -g root -m 755 "$cli" "$base/antigravity"
install -o root -g root -m 755 agy "$base/agy"
install -o root -g root -m 644 studio-format.mjs "$base/studio-format.mjs"
install -o root -g root -m 644 server.mjs "$base/server.mjs"
install -o root -g root -m 644 hamrah-agy-account@.{service,socket} /etc/systemd/system/
for i in 1 2 3; do
  u=hamrah-cli-$i
  if ! getent passwd "$u" >/dev/null; then
    useradd --system --user-group --home-dir "/var/lib/$u" --no-create-home --shell /usr/sbin/nologin "$u"
  fi
  test "$(getent passwd "$u" | cut -d: -f6-7)" = "/var/lib/$u:/usr/sbin/nologin"
  test "$(id -u "$u")" -ne 0
done
systemctl daemon-reload
systemctl enable --now hamrah-agy-account@{1,2,3}.socket
