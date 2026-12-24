#!/usr/bin/env bash
# A bug of Redis itself (github.com/redis/redis/issues/13957): records Redis 7.2.8 through it, has rewind blame name the
# command, and tries the next release on a copy. ROUNDS times, with a new machine and the bug at a random seq.
# Usage: redis.sh [ROUNDS]   (2, about 25 s each, and a minute more the first time, for the two images)
set -euo pipefail
. "$(dirname "$0")/../../scripts/env.sh"
OUT="$ROOT/run/redis-test"; mkdir -p "$OUT"; REWIND="$ROOT/bin/rewind.ts"; fails=0
check() { if [[ "$3" == $2 ]]; then echo "ok    $1: $3"; else echo "FAIL  $1: wanted $2, got $3"; fails=1; fi; }
REC=; trap '[ -z "$REC" ] || kill "$REC" 2>/dev/null || true; "$ROOT/scripts/redis-queue.sh" remove' EXIT
NEW=$("$ROOT/scripts/redis-queue.sh" program 7.2.9 2>/dev/null)

for ((i = 1; i <= ${1:-2}; i++)); do
  "$ROOT/scripts/redis-queue.sh" start 7.2.8 >/dev/null 2>&1
  APP=$(sed -n 's/^APP=//p' "$ROOT/run/redis.env")
  URL="http://$(vx --json machine get "$APP" | jq -r '.shape.devices[] | select(.kind == "net") | .address'):8080"
  bug=$((90 + RANDOM % 70))
  "$REWIND" record --machine redisqueue --every 2s --keep 10 > "$OUT/record.txt" 2>&1 & REC=$!
  timeout 30 "$ROOT/demo/redis-load.ts" --url "$URL" --bug-at $bug > "$OUT/load.txt" 2>&1 || { cat "$OUT/load.txt"; exit 1; }
  sleep 2; kill -INT $REC; wait $REC; REC=
  check "round $i, Redis at the end" '{"ok":false,*' "$(curl -s -m 10 "$URL/verify")"
  "$REWIND" blame --send-to /do > "$OUT/blame-$i.txt" 2>&1 || true
  check "round $i, bug at $bug" "$bug" "$(sed -n 's/^Seq \([0-9]*\) broke the data.*/\1/p' "$OUT/blame-$i.txt")"
  "$REWIND" fix --send-to /do --try restart --try "file=$NEW:/usr/local/bin/redis-server" > "$OUT/fix-$i.txt" 2>&1 || true
  # Redis does not write its count of reads to disk. A restart clears it, and the next read sets it again. So a restart
  # hides the bug when the worker, which reads nothing for 0.25 s before the bad read, has not read since the save.
  gap=$(jq -n --slurpfile t "$ROOT/run/timeline.json" --slurpfile r "$ROOT/run/requests.jsonl" --argjson n "$(sed -n 's/^Copies of save \([0-9]*\) .*/\1/p' "$OUT/fix-$i.txt")" --argjson bug $bug \
    '($r[] | select(.seq == $bug) | .sentAt) - $t[0][$n - 1].askedAt')
  want="BROKEN  (500)  restart; after seq $bug"; [ "$gap" -ge 300 ] || want="*restart*"
  check "round $i, a restart, save $gap ms before" "$want" "$(grep -E '^(BROKEN|holds ).*restart' "$OUT/fix-$i.txt")"
  check "round $i, Redis 7.2.9" "holds   (200)  file=$NEW:/usr/local/bin/redis-server" "$(grep '^holds.*file=' "$OUT/fix-$i.txt")"
done
check "copies left" 0 "$(vx --json machine list | jq '[.machines[] | select(.name | startswith("rw-copy-"))] | length')"
exit $fails
