#!/usr/bin/env bash
# Make the network, boot disk and machine "tinybank", put the app in, wait for /verify.
# Ids go to run/tinybank.env, so a run that failed halfway can be repeated.
set -euo pipefail
. "$(dirname "$0")/env.sh"

if [ -n "${MACHINE:-}" ]; then
  echo "tinybank was already made: $MACHINE (scripts/remove-app.sh removes it)"; exit 1
fi
"$ROOT/scripts/get-node.sh"
if [ -z "${NET:-}" ]; then
  NET=$(vx --json network create --name tinybank --label rewind=demo | jq -r .id); remember NET "$NET"
fi
if [ -z "${DISK:-}" ]; then
  # Registry downloads can stall: at most 3 tries of 1 minute.
  for try in 1 2 3; do
    echo "getting $IMAGE (try $try of 3)"
    D=$(vx --json disk from-image "$IMAGE" --name tinybank-boot --label rewind=demo | jq -r .id)
    if timeout 60 vx disk wait "$D"; then DISK=$D; remember DISK "$D"; break; fi
    timeout 20 vx disk remove "$D" || echo "could not remove $D" >&2
  done
  [ -n "${DISK:-}" ] || { echo "The image could not be downloaded after 3 tries." >&2; exit 1; }
fi

MACHINE=$(vx --json machine create "$DISK" --name tinybank --label rewind=demo --cpus 1 --memory "$MEMORY" \
  --net "eth0=$NET" --wait -- \
  sh -c 'mkdir -p /app /data; until [ -f /app/server.js ]; do sleep 0.5; done; exec node /app/server.js' | jq -r .id)
remember MACHINE "$MACHINE"
# Node first: the machine starts the app as soon as server.js is there.
timeout 120 vx machine fs write "$MACHINE" /node.tar --input "$ROOT/.cache/node.tar"
timeout 60 vx machine exec "$MACHINE" --no-terminal -- sh -c 'tar -xf /node.tar -C / && rm /node.tar && node --version'
vx machine fs write "$MACHINE" /app/server.js --input "$ROOT/demo/server.js"
give_machine_id
wait_verify
echo "tinybank is running: $MACHINE"
