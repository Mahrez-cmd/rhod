#!/usr/bin/env bash
# Records tinybank through the planted bug and has rewind blame name the request, ROUNDS
# times with the bug at a random seq, then once without a bug. Usage: blame.sh [ROUNDS]
set -euo pipefail
. "$(dirname "$0")/../../scripts/env.sh"
: "${MACHINE:?run scripts/start-app.sh first}"
OUT="$ROOT/run/blame-test"; mkdir -p "$OUT"; REWIND="$ROOT/bin/rewind.ts"; fails=0
check() { if [[ "$3" == $2 ]]; then echo "ok    $1: $3"; else echo "FAIL  $1: wanted $2, got $3"; fails=1; fi; }
REC=; trap '[ -z "$REC" ] || kill $REC 2>/dev/null || true' EXIT

run() { # BUG_AT: a fresh bank, 500 transfers, and saves all the while
  "$ROOT/scripts/reset-app.sh" >/dev/null
  "$ROOT/demo/load.ts" --count 500 --bug-at "$1" > "$OUT/load.txt" 2>&1 & LOAD=$!
  sleep 1.5
  "$REWIND" record --machine tinybank --every 5s --keep 5 > "$OUT/record.txt" 2>&1 & REC=$!
  wait $LOAD
  kill -INT $REC; wait $REC; REC=
}

"$REWIND" close --all >/dev/null
for ((i = 1; i <= ${1:-5}; i++)); do
  bug=$((80 + RANDOM % 320))
  run $bug
  "$REWIND" blame > "$OUT/blame-$i.txt" || true
  tail -1 "$OUT/blame-$i.txt"
  check "round $i, bug at $bug" "$bug" "$(sed -n 's/^Seq \([0-9]*\) broke the data.*/\1/p' "$OUT/blame-$i.txt")"
done
run 0
check "no bug" 'No request broke the data: the newest save is healthy.' "$("$REWIND" blame | tail -1)"
check "no bug, replaying everything" 'No request broke the data: the copy was healthy after every one.' \
  "$("$REWIND" blame --good 1 --bad 5 | grep '^No request')"
check "copies left" 0 "$(vx --json machine list | jq '[.machines[] | select(.name | startswith("rw-copy-"))] | length')"
exit $fails
