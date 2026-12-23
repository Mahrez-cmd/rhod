#!/usr/bin/env bash
# Records tinybank through the planted bug, then has rewind bisect find it, with one copy at a time and
# with several.
set -euo pipefail
. "$(dirname "$0")/../../scripts/env.sh"
: "${MACHINE:?run scripts/start-app.sh first}"
OUT="$ROOT/run/bisect-test"; mkdir -p "$OUT"; REWIND="$ROOT/bin/rewind.ts"; fails=0
BUG="${1:-$((300 + RANDOM % 300))}"   # somewhere in the middle of the recording
check() { if [[ "$3" == $2 ]]; then echo "ok    $1: $3"; else echo "FAIL  $1: wanted $2, got $3"; fails=1; fi; }
REC=; trap '[ -z "$REC" ] || kill $REC 2>/dev/null || true' EXIT

"$REWIND" close --all >/dev/null
"$ROOT/scripts/reset-app.sh" >/dev/null
"$ROOT/demo/load.ts" --count 900 --bug-at "$BUG" > "$OUT/load.txt" 2>&1 & LOAD=$!
sleep 1.5
"$REWIND" record --machine tinybank --every 5s --keep 9 > "$OUT/record.txt" 2>&1 & REC=$!
wait $LOAD
kill -INT $REC; wait $REC; REC=

# The truth, from the request log and the times of the saves.
sent=$(jq -r --argjson s "$BUG" 'select(.seq == $s) | .sentAt' "$ROOT/run/requests.jsonl")
want=$(jq -r --argjson t "$sent" '[.[] | select(.askedAt <= $t)] | length' "$ROOT/run/timeline.json")
for ways in 1 4; do
  "$REWIND" bisect --ways $ways | tee "$OUT/bisect.txt"
  got=$(sed -n 's/^It broke between save \([0-9]*\) .* and save \([0-9]*\) .*/\1 \2/p' "$OUT/bisect.txt")
  read -r first last < <(sed -n 's/^Requests sent in between: seq \([0-9]*\) to \([0-9]*\) .*/\1 \2/p' "$OUT/bisect.txt")
  check "--ways $ways: bug $BUG is between these saves" "$want $((want + 1))" "$got"
  check "--ways $ways: bug $BUG is among the requests named ($first to $last)" 1 "$(( first <= BUG && BUG <= last ))"
done
check "copies left" 0 "$(vx --json machine list | jq '[.machines[] | select(.name | startswith("rw-copy-"))] | length')"
check "copy disks left" 0 "$(vx --json disk list | jq '[.disks[] | select(.labels.rewind == "copy")] | length')"
exit $fails
