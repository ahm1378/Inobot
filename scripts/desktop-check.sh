#!/usr/bin/env bash
# Disposable, networkless smoke test for three fresh desktops on the dedicated host.
set -euo pipefail
ids=()
cleanup(){
  for id in "${ids[@]}"; do docker stop --time 4 "$id" >/dev/null & done
  wait
}
trap cleanup EXIT
for n in 1 2 3; do
  ids+=("$(docker run -d --rm --network none --cpus 2 --memory 2g --pids-limit 2048 --cap-drop ALL --security-opt no-new-privileges ghcr.io/elie222/rakazo/computer:v0.32.0)")
done
sleep 5
for id in "${ids[@]}"; do
  docker exec "$id" /usr/bin/env -u LD_PRELOAD sh -c 'xdpyinfo -display :1 | grep dimensions; pgrep -x fluxbox >/dev/null; echo "Browser processes: $(pgrep -xc chrome || true)"'
done
docker stats --no-stream --format '{{.Name}} {{.MemUsage}} {{.CPUPerc}}' "${ids[@]}"
free -h
