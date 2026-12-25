#!/usr/bin/env bash
# rhod blame --verify on Dragonfly 2.2.1 as it is: the request it names, tested with and without it on copies, and the requests before
# it that the failure needs as well. Then the same recording with a check that sees the failure only half of the time: there
# it must not call anything reproducible. Usage: verified.sh [ROUNDS]   (1, about a minute and a half each)
set -euo pipefail
. "$(dirname "$0")/../../scripts/env.sh"
OUT="$ROOT/run/verified-test"; mkdir -p "$OUT"; RHOD="$ROOT/bin/rhod.ts"; T="$ROOT/run/timeline.json" LOG="$ROOT/run/recorded.jsonl"; fails=0
REC=; trap '[ -z "$REC" ] || kill "$REC" 2>/dev/null || true; "$ROOT/scripts/redis-queue.sh" remove' EXIT

for ((i = 1; i <= ${1:-1}; i++)); do
  "$ROOT/scripts/redis-queue.sh" start alone > "$OUT/start.txt" 2>&1 || { cat "$OUT/start.txt"; exit 1; }
  "$RHOD" record --machine redisqueue --every 1s --keep 20 --proxy 8083 --port 6379 > "$OUT/record.txt" 2>&1 & REC=$!
  until grep -q ' saved rhod-' "$OUT/record.txt"; do kill -0 $REC || { cat "$OUT/record.txt"; exit 1; }; sleep 0.1; done
  timeout 60 "$ROOT/demo/plain-load.ts" --url http://127.0.0.1:8083 --count 330 > "$OUT/load.txt" 2>&1 || { cat "$OUT/load.txt"; exit 1; }
  sleep 1.2; kill -INT $REC; wait $REC; REC=
  bug=$(jq -r --argjson t "$(sed -n 's/^bug //p' "$OUT/load.txt")" 'select(.sentAt >= $t and .raw != null and (.raw | @base64d | startswith("[\"XTRIM\""))) | .seq' "$LOG" | head -1)

  "$RHOD" blame --verify --ways 4 --port 6379 --check "$ROOT/demo/lag-check.sh" > "$OUT/blame-$i.txt" 2>&1 || true
  check "round $i, the trigger" "$bug" "$(sed -n 's/^Request \([0-9]*\) triggers the failure.*/\1/p' "$OUT/blame-$i.txt")"
  check "round $i, with and without it" "REPRODUCIBLE: fails 5 of 5 with it, 0 of 5 without." "$(grep '^REPRODUCIBLE' "$OUT/blame-$i.txt" || true)"
  # The truth: only jobs that nobody read can be counted wrong. The trim leaves 10, so it takes 11 waiting ones, those of the save included.
  check "round $i, all that it also needs are new jobs" 0 "$(grep -E '^  [0-9]+ \{' "$OUT/blame-$i.txt" | grep -vc '"XADD","jobs"' || true)"
  check "round $i, how many, each needed in 3 of 3" "[1-9]*" "$(grep -cE '^  [0-9]+ \{.*without it: 0 of 3$' "$OUT/blame-$i.txt" || true)"
  echo "      $(tail -1 "$OUT/blame-$i.txt")"

  read -r good last < <(sed -n 's/^It broke between save \([0-9]*\) .* and save \([0-9]*\) .*/\1 \2/p' "$OUT/blame-$i.txt")
  "$ROOT/scripts/clock.sh" "$OUT/flaky-seconds.txt" "$RHOD" blame --verify --ways 4 --good "$good" --bad "$last" --port 6379 --check "$ROOT/test/live/flaky-check.sh" >/dev/null || true
  cut -c9- "$OUT/flaky-seconds.txt" > "$OUT/flaky-$i.txt"
  check "round $i, no request named by a check that comes and goes" "" "$(grep 'triggers the failure' "$OUT/flaky-$i.txt" || true)"
  check "round $i, a check that comes and goes" "@(Not reproduced|NOT REPRODUCED|NOT THIS REQUEST|INCONCLUSIVE)" "$(grep -oE '^(Not reproduced|NOT REPRODUCED|NOT THIS REQUEST|INCONCLUSIVE|REPRODUCIBLE)' "$OUT/flaky-$i.txt" | tail -1)"
done
check "copies left" 0 "$(vx --json machine list | jq '[.machines[] | select(.name | startswith("rhod-copy-"))] | length')"
exit $fails
