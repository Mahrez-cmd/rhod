#!/usr/bin/env bash
# Records the bank of two machines through a bug that only the two together show, and has rewind blame name the
# request, ROUNDS times with new machines and the bug at a random seq. Usage: group.sh [ROUNDS]   (2, about 25 s each)
set -euo pipefail
. "$(dirname "$0")/../../scripts/env.sh"
OUT="$ROOT/run/group-test"; mkdir -p "$OUT"; REWIND="$ROOT/bin/rewind.ts"; fails=0
check() { if [[ "$3" == $2 ]]; then echo "ok    $1: $3"; else echo "FAIL  $1: wanted $2, got $3"; fails=1; fi; }
REC= LOAD=; trap 'for p in $REC $LOAD; do kill "$p" 2>/dev/null || true; done; "$ROOT/scripts/split-bank.sh" remove' EXIT

for ((i = 1; i <= ${1:-2}; i++)); do
  "$ROOT/scripts/split-bank.sh" start >/dev/null 2>&1
  APP=$(sed -n 's/^APP=//p' "$ROOT/run/split.env")
  URL="http://$(vx --json machine get "$APP" | jq -r '.shape.devices[] | select(.kind == "net") | .address'):8080"
  bug=$((90 + RANDOM % 70))
  "$REWIND" record --machine splitbank --machine splitbank-db --every 2s --keep 10 > "$OUT/record-$i.txt" 2>&1 & REC=$!
  "$ROOT/demo/load.ts" --url "$URL" --count 200 --bug-at $bug > "$OUT/load.txt" 2>&1 & LOAD=$!
  for ((t = 0; t < 50; t++)); do kill -0 $LOAD 2>/dev/null || break; sleep 0.5; done
  kill $LOAD 2>/dev/null && { echo "the load took over 25 s" >&2; exit 1; }
  wait $LOAD || { cat "$OUT/load.txt"; exit 1; }; LOAD=
  sleep 2; kill -INT $REC; wait $REC; REC=
  "$REWIND" blame > "$OUT/blame-$i.txt" 2>&1 || true
  check "round $i, bug at $bug" "$bug" "$(sed -n 's/^Seq \([0-9]*\) broke the data.*/\1/p' "$OUT/blame-$i.txt")"
  check "round $i, saves that failed" 0 "$(jq '[.[] | select(.status != "ready")] | length' "$ROOT/run/timeline.json")"
  jq -c '.[] | {spreadMs, heldMs, readyMs: (.readyAt - .askedAt)}' "$ROOT/run/timeline.json" >> "$OUT/times.jsonl"
done
check "copies left" 0 "$(vx --json machine list | jq '[.machines[] | select(.name | startswith("rw-copy-"))] | length')"
check "copy networks left" 0 "$(vx --json network list | jq '[.networks[] | select(.labels.rewind == "copy")] | length')"
exit $fails
