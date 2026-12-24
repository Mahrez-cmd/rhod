#!/usr/bin/env bash
# What saves take of the pool: records tinybank under load, SAVES saves of which the last KEEP are kept, and
# reads the room that is left as it goes. Then removes the saves, to see what comes back.
# Usage: bench/storage.sh [SAVES] [KEEP]   (30 5, about a minute); a line in bench/results/storage.jsonl
# The recorder stops by itself well before the pool is full. It resets tinybank and removes its earlier saves.
set -euo pipefail
. "$(dirname "$0")/../scripts/env.sh"
: "${MACHINE:?run scripts/start-app.sh first}"
SAVES="${1:-30}" KEEP="${2:-5}"; OUT="$ROOT/run/storage"; mkdir -p "$OUT"
free() { vx --json node get worker-0 | jq .poolFree; }
settled() { local a b; a=$(free); for _ in $(seq 8); do sleep 1; b=$(free); [ "$a" = "$b" ] && break; a=$b; done; echo "$a"; }
forget_saves() { for p in $(vx --json point list --machine "$MACHINE" --label rewind=record | jq -r '.points[].id'); do vx point remove "$p" >/dev/null; done; }
REC= LOAD=; trap 'for p in $REC $LOAD; do kill "$p" 2>/dev/null || true; done' EXIT

"$ROOT/scripts/reset-app.sh" >/dev/null; forget_saves
start=$(settled)
"$ROOT/demo/load.ts" --count $((SAVES * 20 + 60)) --bug-at 0 > "$OUT/load.txt" 2>&1 & LOAD=$!
"$ROOT/bin/rewind.ts" record --machine tinybank --every 1s --keep "$KEEP" > "$OUT/record.txt" 2>&1 & REC=$!
samples=
for ((t = 0; t < SAVES * 3; t++)); do
  n=$(grep -c ' saved rw-' "$OUT/record.txt" || true); samples+="[$n,$(free)],"
  [ "$n" -lt "$SAVES" ] && kill -0 $REC 2>/dev/null || break
  sleep 1
done
kill -INT $REC 2>/dev/null || true; wait $REC || true; REC=
kill $LOAD 2>/dev/null || true; LOAD=
made=$(grep -c ' saved rw-' "$OUT/record.txt"); full=$(settled); forget_saves; after=$(settled)
jq -nc --argjson made "$made" --argjson keep "$KEEP" --argjson start "$start" --argjson full "$full" --argjson after "$after" --argjson samples "[${samples%,}]" \
  '{at: (now | todate), made: $made, keep: $keep, usedBySaves: ($start - $full), leftWithoutSaves: ($start - $after), samples: ($samples | map([.[0], $start - .[1]]))}' | tee -a "$ROOT/bench/results/storage.jsonl"
