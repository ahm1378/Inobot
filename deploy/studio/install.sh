#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
test -x /opt/hamrah/agy-runtime/agy
test -x /opt/hamrah/agy-runtime/node
id hamrah-agy >/dev/null
# Build the worker separately with esbuild in the source checkout.
install -o root -g root -m644 "${1:-studio-worker.mjs}" /opt/hamrah/agy-runtime/studio-worker.mjs
install -o root -g root -m644 hamrah-studio.socket hamrah-studio@.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now hamrah-studio.socket
systemctl is-active hamrah-studio.socket
