#!/usr/bin/env bash
# Do copies answer as the real app did? On Dragonfly 2.2.1 as it is, with ordinary clients, whose answers carry ids made from the clock.
# 1. Between every two saves a replay of all that was recorded gets the answers of the recording, but for those ids; with one counting request
#    left out it does not.
# 2. rhod blame says so by itself, and names the request.
# Usage: answers.sh [ROUNDS]   (1, about 40 s each)
set -euo pipefail
. "$(dirname "$0")/../../scripts/env.sh"
OUT="$ROOT/run/answers-test"; mkdir -p "$OUT"; RHOD="$ROOT/bin/rhod.ts"; LOG="$ROOT/run/recorded.jsonl"; fails=0
REC=; trap '[ -z "$REC" ] || kill "$REC" 2>/dev/null || true; "$ROOT/scripts/redis-queue.sh" remove' EXIT

for ((i = 1; i <= ${1:-1}; i++)); do
  "$ROOT/scripts/redis-queue.sh" start alone > "$OUT/start.txt" 2>&1 || { cat "$OUT/start.txt"; exit 1; }
  "$RHOD" record --machine redisqueue --every 1s --keep 20 --proxy 8083 --port 6379 > "$OUT/record.txt" 2>&1 & REC=$!
  until grep -q ' saved rhod-' "$OUT/record.txt"; do kill -0 $REC || { cat "$OUT/record.txt"; exit 1; }; sleep 0.1; done
  timeout 60 "$ROOT/demo/plain-load.ts" --url http://127.0.0.1:8083 --count 330 > "$OUT/load.txt" 2>&1 || { cat "$OUT/load.txt"; exit 1; }
  sleep 1.2; kill -INT $REC; wait $REC; REC=
  all=$("$ROOT/bench/answers.ts" 2> "$OUT/answers.txt") || { cat "$OUT/answers.txt"; all='{}'; }
  echo "$all" > "$OUT/answers-$i.json"
  check "round $i, answers of true replays that were as recorded" "$(jq -r '"\(.of) of \(.of)"' <<< "$all")" "$(jq -r '"\(.same) of \(.of)"' <<< "$all")"
  check "round $i, noticed that a counting request was left out" "$(jq -r '"\(.left_out) of \(.left_out)"' <<< "$all")" "$(jq -r '"\(.noticed) of \(.left_out)"' <<< "$all")"

  bug=$(jq -r --argjson t "$(sed -n 's/^bug //p' "$OUT/load.txt")" 'select(.sentAt >= $t and .raw != null and (.raw | @base64d | startswith("[\"XTRIM\""))) | .seq' "$LOG" | head -1)
  "$RHOD" blame --port 6379 --check "$ROOT/demo/lag-check.sh" > "$OUT/blame-$i.txt" 2>&1 || true
  check "round $i, the request" "$bug" "$(sed -n 's/^Request \([0-9]*\) triggers the failure.*/\1/p' "$OUT/blame-$i.txt")"
  check "round $i, blame about the answers" "all, no warning" "$(sed -nE 's/^Compared with the recording, on 6 copies: ([0-9]+) of \1 requests.*/all/p' "$OUT/blame-$i.txt"), $(grep -q '^warning' "$OUT/blame-$i.txt" && echo a warning || echo no warning)"
done
check "copies left" 0 "$(vx --json machine list | jq '[.machines[] | select(.name | startswith("rhod-copy-"))] | length')"
exit $fails
