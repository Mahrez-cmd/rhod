#!/usr/bin/env bash
# What the memory in a save is for: records tinybank through the planted bug, then searches the same saves
# with their memory and from their disks alone. Usage: disk.sh [ROUNDS]   (3, about 20 s each)
set -euo pipefail
. "$(dirname "$0")/../../scripts/env.sh"
: "${MACHINE:?run scripts/start-app.sh first}"
OUT="$ROOT/run/disk-test"; mkdir -p "$OUT"; REWIND="$ROOT/bin/rewind.ts"; fails=0
check() { if [[ "$3" == $2 ]]; then echo "ok    $1: $3"; else echo "FAIL  $1: wanted $2, got $3"; fails=1; fi; }
REC=; trap '[ -z "$REC" ] || kill $REC 2>/dev/null || true' EXIT

"$REWIND" close --all >/dev/null
for ((i = 1; i <= ${1:-3}; i++)); do
  # Virtax keeps part of the pool for new disks. Below that every machine that is there already stands still.
  free=$(vx --json node get worker-0 | jq .poolFree); reserve=$(vx --json cluster pool | jq .reserve)
  if [ "$free" -lt $((reserve + 5 * 1024 ** 3)) ]; then
    echo "too little of the pool is free for another round; scripts/remove-app.sh makes room" >&2; exit 1
  fi
  bug=$((90 + RANDOM % 70))   # after the first save that is kept, before the last
  "$ROOT/scripts/reset-app.sh" >/dev/null
  "$ROOT/demo/load.ts" --count 200 --bug-at $bug > "$OUT/load.txt" 2>&1 & LOAD=$!
  sleep 1
  "$REWIND" record --machine tinybank --every 2s --keep 5 > "$OUT/record.txt" 2>&1 & REC=$!
  # A stalled load would leave the recorder saving on and on.
  for ((t = 0; t < 40; t++)); do kill -0 $LOAD 2>/dev/null || break; sleep 0.5; done
  kill $LOAD 2>/dev/null && { echo "the load took over 20 s" >&2; exit 1; }
  wait $LOAD; sleep 2
  kill -INT $REC; wait $REC; REC=

  "$REWIND" bisect > "$OUT/memory-$i.txt" 2>&1 || true
  read -r first last < <(sed -n 's/^Requests sent in between: seq \([0-9]*\) to \([0-9]*\) .*/\1 \2/p' "$OUT/memory-$i.txt") || true
  check "round $i, with memory: bug $bug is among those found (${first:-none} to ${last:-none})" 1 "$(( ${first:-1} <= bug && bug <= ${last:-0} ))"
  "$REWIND" bisect --disk-only > "$OUT/disk-$i.txt" 2>&1 || true
  check "round $i, disks alone: the newest save" '*healthy*200*' "$(head -1 "$OUT/disk-$i.txt")"
  check "round $i, disks alone: the search" '*newest save is healthy*' "$(tail -1 "$OUT/disk-$i.txt")"
done
check "copies left" 0 "$(vx --json machine list | jq '[.machines[] | select(.name | startswith("rw-copy-"))] | length')"
check "copy disks left" 0 "$(vx --json disk list | jq '[.disks[] | select(.labels.rewind == "copy")] | length')"
exit $fails
