#!/usr/bin/env bash
# tinybank on two machines, "splitbank" (the app) and "splitbank-db", on a network of their own.
# Usage: split-bank.sh start | remove     start makes them anew; ids are in run/split.env
set -euo pipefail
. "$(dirname "$0")/env.sh"
: "${BASE:?run scripts/start-app.sh first: it makes the disk that these start from}"
STATE="$ROOT/run/split.env"; NET= APP= DB=
[ -f "$STATE" ] && . "$STATE"

remove() {
  "$ROOT/bin/rewind.ts" close --all >/dev/null
  local m p
  for m in $APP $DB; do
    for p in $(vx --json point list --machine "$m" --label rewind=record | jq -r '.points[].id'); do gone_is_fine vx point remove "$p" >/dev/null; done
    vx machine stop "$m" --force --wait >/dev/null 2>&1 || true
    gone_is_fine vx machine remove "$m" --disks all >/dev/null
  done
  [ -z "$NET" ] || gone_is_fine vx network remove "$NET" >/dev/null
  rm -f "$STATE"; NET= APP= DB=
}
make() { # NAME ROLE [NET OPTIONS]; prints the id
  local name=$1 role=$2 disk id; shift 2
  disk=$(vx --json disk copy "$BASE" --name "$name-boot" --label rewind=demo | jq -r .id); vx disk wait "$disk" >/dev/null
  id=$(vx --json machine create "$disk" --name "$name" --label rewind=demo --cpus 1 --memory 512M --net "eth0=$NET" "$@" --wait -- \
    sh -c "mkdir -p /app; until [ -f /app/split.js ]; do sleep 0.2; done; exec node /app/split.js $role" | jq -r .id)
  vx machine fs write "$id" /app/split.js --input "$ROOT/demo/split.js" >/dev/null
  vx machine exec "$id" --no-terminal -- sync </dev/null   # or a crash loses the app itself
  MACHINE=$id give_machine_id >/dev/null
  echo "$id"
}
case "${1:-}" in
  remove) remove ;;
  start)
    remove
    SERVICES=()
    if vx --json guest-service list | jq -e '.guestServices[] | select(.name == "rewind-helper")' >/dev/null; then SERVICES=(--service rewind-helper); fi
    NET=$(vx --json network create --name splitbank --label rewind=demo | jq -r .id); remember NET "$NET"
    DB=$(make splitbank-db db --known-as eth0=db "${SERVICES[@]}"); remember DB "$DB"
    APP=$(make splitbank app "${SERVICES[@]}"); remember APP "$APP"
    MACHINE=$APP wait_verify ;;
  *) echo "usage: split-bank.sh start | remove" >&2; exit 2 ;;
esac
