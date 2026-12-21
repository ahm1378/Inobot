#!/bin/bash
set -euo pipefail
# Install only the per-owner broker. The dedicated service account and official
# Antigravity CLI must already exist and be authenticated by their owner.
id hamrah-agy >/dev/null
test -x /var/lib/hamrah-agy/.local/bin/agy
runtime=/opt/hamrah/agy-runtime
install -d -m755 "$runtime"
test -x "$runtime/qemu-x86_64"
install -m755 agy "$runtime/agy"
install -m644 review-worker.mjs "$runtime/review-worker.mjs"
if ! test -x "$runtime/node"; then
  container=$(cd /opt/hamrah/app && docker compose ps -q hamrah)
  docker cp "$container:/usr/local/bin/node" "$runtime/node"
  chmod 755 "$runtime/node"
fi
"$runtime/node" -v
install -m644 hamrah-review.socket hamrah-review@.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now hamrah-review.socket
systemctl is-active hamrah-review.socket
