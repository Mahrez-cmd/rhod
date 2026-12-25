#!/usr/bin/env bash
# Is a replay true to what happened? On Dragonfly 2.2.1 as it is, with demo/dragonfly-state.sh to say what it holds.
# 1. Ordinary clients and the bug: blame --state finds that the replays end in what the broken save holds, and names the request.
#    Between all other saves that follow each other the replays do so too, and with one request left out that adds something they do not.
# 2. Clients that race for the same value, and one request that somebody sends beside the recorder: between those two saves, and only
#    there, the replays must not match.
# 3. The bug again, with such requests all the time: blame must say NOT PROVEN and name none.
# Usage: matched.sh [ROUNDS]   (1, about a minute and a half each)
set -euo pipefail
. "$(dirname "$0")/../../scripts/env.sh"
OUT="$ROOT/run/matched-test"; mkdir -p "$OUT"; RHOD="$ROOT/bin/rhod.ts"; T="$ROOT/run/timeline.json" LOG="$ROOT/run/recorded.jsonl"; fails=0
REC= BESIDE=; trap 'for p in $REC $BESIDE; do kill "$p" 2>/dev/null || true; done; "$ROOT/scripts/redis-queue.sh" remove' EXIT
start() {
  "$ROOT/scripts/redis-queue.sh" start alone > "$OUT/start.txt" 2>&1 || { cat "$OUT/start.txt"; exit 1; }
  "$RHOD" record --machine redisqueue --every 1s --keep 20 --proxy 8083 --port 6379 > "$OUT/record.txt" 2>&1 & REC=$!
  until grep -q ' saved rhod-' "$OUT/record.txt"; do kill -0 $REC || { cat "$OUT/record.txt"; exit 1; }; sleep 0.1; done
}
beside() { curl -sf -m 5 -d '["INCR","beside"]' "$(tail -1 "$OUT/start.txt")/api" >/dev/null; }
end() { sleep 1.2; kill -INT $REC; wait $REC; REC=; }
blame() { "$RHOD" blame --ways 5 --port 6379 --check "$ROOT/demo/lag-check.sh" --state "$ROOT/demo/dragonfly-state.sh" "$@"; }

for ((i = 1; i <= ${1:-1}; i++)); do
  start
  timeout 60 "$ROOT/demo/plain-load.ts" --url http://127.0.0.1:8083 --count 330 > "$OUT/load.txt" 2>&1 || { cat "$OUT/load.txt"; exit 1; }
  end
  bug=$(jq -r --argjson t "$(sed -n 's/^bug //p' "$OUT/load.txt")" 'select(.sentAt >= $t and .raw != null and (.raw | @base64d | startswith("[\"XTRIM\""))) | .seq' "$LOG" | head -1)
  blame > "$OUT/blame-$i.txt" 2>&1 || true
  check "round $i, replays that ended in what the broken save holds" "3 of 3" "$(sed -n 's/^The replay is true to what happened: \([0-9]* of [0-9]*\) .*/\1/p' "$OUT/blame-$i.txt")"
  check "round $i, the request" "$bug" "$(sed -n 's/^Request \([0-9]*\) triggers the failure.*/\1/p' "$OUT/blame-$i.txt")"
  all=$("$ROOT/bench/match.ts" 2> "$OUT/match.txt") || { cat "$OUT/match.txt"; all='{}'; }
  check "round $i, true replays, between every two saves" "$(jq -r '"\(.replays) of \(.replays)"' <<< "$all")" "$(jq -r '"\(.same) of \(.replays)"' <<< "$all")"
  check "round $i, noticed that a request was left out" "$(jq -r '"\(.spoiled) of \(.spoiled)"' <<< "$all")" "$(jq -r '"\(.noticed) of \(.spoiled)"' <<< "$all")"

  start
  "$ROOT/demo/racing-load.ts" http://127.0.0.1:8083 5 6 20 > "$OUT/race.txt" 2>&1 & LOAD=$!
  at=$((3 + RANDOM % 3)) # just after this save, so well before the next
  until [ "$(grep -c ' saved rhod-' "$OUT/record.txt")" -ge $at ]; do sleep 0.02; done
  at=$(grep -c ' saved rhod-' "$OUT/record.txt"); beside
  wait $LOAD || { cat "$OUT/race.txt"; exit 1; }
  end
  all=$("$ROOT/bench/match.ts" 2> "$OUT/match.txt") || { cat "$OUT/match.txt"; all='{}'; }
  check "round $i, clients that race: true but between the saves where one was sent beside" "\\[$at\\], $(jq '(.pairs - 1) * 3' <<< "$all") true" "$(jq -r '"\(.wrong | tojson), \(.same) true"' <<< "$all")"

  start
  (while :; do beside; sleep 0.3; done) & BESIDE=$!
  timeout 60 "$ROOT/demo/plain-load.ts" --url http://127.0.0.1:8083 --count 200 --bug-at 130 > "$OUT/load.txt" 2>&1 || { cat "$OUT/load.txt"; exit 1; }
  end; kill $BESIDE; wait $BESIDE 2>/dev/null || true; BESIDE=
  "$ROOT/scripts/clock.sh" "$OUT/beside-seconds.txt" "$RHOD" blame --port 6379 --ways 5 --check "$ROOT/demo/lag-check.sh" --state "$ROOT/demo/dragonfly-state.sh" >/dev/null || true
  cut -c9- "$OUT/beside-seconds.txt" > "$OUT/beside-$i.txt"
  check "round $i, requests beside the recorder" "NOT PROVEN: 3 of 3, none named" "$(sed -n 's/^\(NOT PROVEN: 3 of 3\) .*/\1/p' "$OUT/beside-$i.txt"), $(grep -q 'triggers the failure' "$OUT/beside-$i.txt" && echo named || echo none named)"
done
check "copies left" 0 "$(vx --json machine list | jq '[.machines[] | select(.name | startswith("rhod-copy-"))] | length')"
exit $fails
