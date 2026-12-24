#!/usr/bin/env bash
# A bug of Dragonfly 2.2.1 itself, found with this project: after a trim takes jobs that nobody has read, it still counts
# them as waiting. Records it, and has rhod blame name the command. ROUNDS times, with a new machine and a random seq.
# Usage: dragonfly.sh [ROUNDS]   (2, about 25 s each)
set -euo pipefail
. "$(dirname "$0")/../../scripts/env.sh"
OUT="$ROOT/run/dragonfly-test"; mkdir -p "$OUT"; RHOD="$ROOT/bin/rhod.ts"; fails=0
REC=; trap '[ -z "$REC" ] || kill "$REC" 2>/dev/null || true; "$ROOT/scripts/redis-queue.sh" remove' EXIT

for ((i = 1; i <= ${1:-2}; i++)); do
  "$ROOT/scripts/redis-queue.sh" start dragonfly > "$OUT/start.txt" 2>&1 || { cat "$OUT/start.txt"; exit 1; }
  APP=$(sed -n 's/^APP=//p' "$ROOT/run/redis.env")
  URL="http://$(vx --json machine get "$APP" | jq -r '.shape.devices[] | select(.kind == "net") | .address'):8080"
  bug=$((90 + RANDOM % 70))
  "$RHOD" record --machine redisqueue --every 2s --keep 10 > "$OUT/record.txt" 2>&1 & REC=$!
  timeout 30 "$ROOT/demo/redis-load.ts" --url "$URL" --stall --bug-at $bug > "$OUT/load.txt" 2>&1 || { cat "$OUT/load.txt"; exit 1; }
  sleep 2; kill -INT $REC; wait $REC; REC=
  end=$(curl -s -m 10 "$URL/verify")
  check "round $i, 5 to 7 jobs too many at the end" "[567]" "$(jq '.lag - .left' <<<"$end")"
  "$RHOD" blame --send-to /do > "$OUT/blame-$i.txt" 2>&1 || true
  check "round $i, bug at $bug" "$bug" "$(sed -n 's/^Seq \([0-9]*\) triggers the failure.*/\1/p' "$OUT/blame-$i.txt")"
done
check "copies left" 0 "$(vx --json machine list | jq '[.machines[] | select(.name | startswith("rhod-copy-"))] | length')"
exit $fails
