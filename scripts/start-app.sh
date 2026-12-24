#!/usr/bin/env bash
# Make the network, boot disk and machine "tinybank", put the app in, wait for /verify.
# Ids go to run/tinybank.env, so a run that failed halfway can be repeated.
set -euo pipefail
. "$(dirname "$0")/env.sh"

if [ -n "${MACHINE:-}" ]; then
  echo "tinybank was already made: $MACHINE (scripts/remove-app.sh removes it)"; exit 1
fi

# Another folder's copy of rewind may have made one; two of the same name cannot be told apart.
other=$(vx --json machine list | jq -r '[.machines[] | select(.name == "tinybank") | .id] | join(" ")')
if [ -n "$other" ]; then
  echo "there is already a machine called tinybank, not made from this folder: $other" >&2
  echo "Remove it with scripts/remove-app.sh in the folder that made it, or with: vx machine stop $other; vx machine remove $other --disks all" >&2
  echo "The second way leaves its saves and its network; find them with vx point list and vx network list, and remove them with vx point remove and vx network remove." >&2
  exit 1
fi

# A disk with busybox and Node, made once and then copied for each tinybank: a copy takes
# no time, and putting Node on a disk takes most of a minute.
make_base() {
  "$ROOT/scripts/get-node.sh"
  local disk= builder= try d
  # Registry downloads can stall: at most 3 tries of 1 minute.
  for try in 1 2 3; do
    echo "getting $IMAGE (try $try of 3)"
    d=$(vx --json disk from-image "$IMAGE" --name tinybank-base --label rewind=demo | jq -r .id)
    if timeout 60 vx disk wait "$d"; then disk=$d; break; fi
    timeout 20 vx disk remove "$d" || echo "could not remove $d" >&2
  done
  [ -n "$disk" ] || { echo "The image could not be downloaded after 3 tries." >&2; return 1; }
  # Interrupted from here on: do not leave the half-made base behind.
  trap 'if [ -n "$builder" ]; then vx machine stop "$builder" --force --wait; vx machine remove "$builder" --disks all; fi; exit 130' INT TERM
  builder=$(vx --json machine create "$disk" --name tinybank-base --label rewind=demo --cpus 1 --memory 256M --wait -- \
    sh -c 'trap exit TERM; while :; do sleep 1; done' | jq -r .id)
  if timeout 120 vx machine fs write "$builder" /node.tgz --input "$ROOT/.cache/node.tgz" &&
     timeout 120 vx machine exec "$builder" --no-terminal -- sh -c 'tar -xzf /node.tgz -C / && rm /node.tgz && node --version && sync' </dev/null
  then
    vx machine stop "$builder" --wait; vx machine remove "$builder"; trap - INT TERM
    BASE=$disk; remember BASE "$disk"
  else
    vx machine stop "$builder" --force --wait; vx machine remove "$builder" --disks all
    echo "Node could not be put on the base disk." >&2; return 1
  fi
}
if [ -n "${BASE:-}" ] && ! vx --json disk get "$BASE" >/dev/null 2>&1; then forget BASE; BASE=; fi
[ -n "${BASE:-}" ] || make_base

if [ -z "${NET:-}" ]; then
  NET=$(vx --json network create --name tinybank --label rewind=demo | jq -r .id); remember NET "$NET"
fi
if [ -z "${DISK:-}" ]; then
  DISK=$(vx --json disk copy "$BASE" --name tinybank-boot --label rewind=demo | jq -r .id); remember DISK "$DISK"
  vx disk wait "$DISK"
fi
# The helper of helper/, if this cluster has it.
SERVICES=()
if vx --json guest-service list | jq -e '.guestServices[] | select(.name == "rewind-helper")' >/dev/null; then
  SERVICES=(--service rewind-helper)
fi
MACHINE=$(vx --json machine create "$DISK" --name tinybank --label rewind=demo --cpus 1 --memory "$MEMORY" \
  --net "eth0=$NET" "${SERVICES[@]}" --wait -- \
  sh -c 'mkdir -p /app /data; until [ -f /app/server.js ]; do sleep 0.5; done; exec node /app/server.js' | jq -r .id)
remember MACHINE "$MACHINE"
vx machine fs write "$MACHINE" /app/server.js --input "$ROOT/demo/server.js"
vx machine exec "$MACHINE" --no-terminal -- sync </dev/null   # or a crash loses the app itself
give_machine_id
wait_verify
echo "tinybank is running: $MACHINE"
