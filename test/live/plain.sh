#!/usr/bin/env bash
# An app that knows nothing of Rhod: the official release of Dragonfly 2.2.1, nothing in front of it, asked over its own HTTP
# interface. The requests have no numbers and some arrive at the same time. rhod record --proxy writes them down, a check on this
# computer judges the copies, and blame has to name the one after which Dragonfly counts wrong (its issue 9022). Also, the visits
# counted in a save have to be exactly those recorded up to it: none lost, none too many.
# Usage: plain.sh [ROUNDS]   (2, about 30 s each)
set -euo pipefail
. "$(dirname "$0")/../../scripts/env.sh"
OUT="$ROOT/run/plain-test"; mkdir -p "$OUT"; RHOD="$ROOT/bin/rhod.ts"; T="$ROOT/run/timeline.json" LOG="$ROOT/run/recorded.jsonl"; fails=0
REC=; trap '[ -z "$REC" ] || kill "$REC" 2>/dev/null || true; "$ROOT/scripts/redis-queue.sh" remove' EXIT

for ((i = 1; i <= ${1:-2}; i++)); do
  "$ROOT/scripts/redis-queue.sh" start alone > "$OUT/start.txt" 2>&1 || { cat "$OUT/start.txt"; exit 1; }
  "$RHOD" record --machine redisqueue --every 1s --keep 20 --proxy 8083 --port 6379 > "$OUT/record.txt" 2>&1 & REC=$!
  until grep -q ' saved rhod-' "$OUT/record.txt"; do kill -0 $REC || { cat "$OUT/record.txt"; exit 1; }; sleep 0.1; done
  timeout 60 "$ROOT/demo/plain-load.ts" --url http://127.0.0.1:8083 > "$OUT/load.txt" 2>&1 || { cat "$OUT/load.txt"; exit 1; }
  sleep 1.5; kill -INT $REC; wait $REC; REC=
  sent=$(sed -n 's/^bug //p' "$OUT/load.txt")
  # The trim that the load says did it, as the recorder numbered it.
  bug=$(jq -r --argjson t "$sent" 'select(.sentAt >= $t and .raw != null and (.raw | @base64d | startswith("[\"XTRIM\""))) | .seq' "$LOG" | head -1)
  "$RHOD" blame --port 6379 --check "$ROOT/demo/lag-check.sh" > "$OUT/blame-$i.txt" 2>&1 || true
  check "round $i, the request" "$bug" "$(sed -n 's/^Request \([0-9]*\) triggers the failure.*/\1/p' "$OUT/blame-$i.txt")"
  for row in 3 6 9; do
    holds=$(jq --argjson r $row '.[$r - 1].holds' "$T")
    at=$("$RHOD" open --index $row | sed -n 's/^rhod-copy-1  \([0-9.]*\) .*/\1/p')
    have=$(curl -s -m 5 --retry 20 --retry-connrefused --retry-delay 1 -d '["GET","visits"]' "http://$at:6379/api" | jq -r '.result // 0')
    want=$(jq -r --argjson h "$holds" 'select(.seq <= $h and .raw != null and (.raw | @base64d) == "[\"INCR\",\"visits\"]") | .seq' "$LOG" | wc -l)
    check "round $i, visits in save $row" "$want" "$have"
    "$RHOD" close --all >/dev/null
  done
  # From save 3 on, the recorded requests must lead a copy to exactly what save 9 holds: INCR counts one that is sent twice, or not at all.
  check "round $i, visits after replaying from save 3 to 9" "$want" "$("$ROOT/test/live/replay-count.ts" 3 9)"
done
check "copies left" 0 "$(vx --json machine list | jq '[.machines[] | select(.name | startswith("rhod-copy-"))] | length')"
exit $fails
