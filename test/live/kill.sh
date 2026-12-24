#!/usr/bin/env bash
# Kills rhod record with SIGKILL while it holds two machines for a save, ROUNDS times. The machines must never be left
# standing still, and the next recorder must start as if nothing had happened. Usage: kill.sh [ROUNDS]   (10, about 8 s each)
set -euo pipefail
. "$(dirname "$0")/../../scripts/env.sh"
OUT="$ROOT/run/kill-test"; mkdir -p "$OUT"; RHOD="$ROOT/bin/rhod.ts"; fails=0
REC=; trap '[ -z "$REC" ] || kill -9 "$REC" 2>/dev/null || true; "$ROOT/scripts/split-bank.sh" remove' EXIT
"$ROOT/scripts/split-bank.sh" start >/dev/null 2>&1
. "$ROOT/run/split.env"
phase() { vx --json machine get "$1" | jq -r .phase; }
held=0
for ((i = 1; i <= ${1:-10}; i++)); do
  "$RHOD" record --machine splitbank --machine splitbank-db --every 400ms --keep 5 > "$OUT/record-$i.txt" 2>&1 & REC=$!
  until grep -q ' saved rhod-' "$OUT/record-$i.txt"; do kill -0 $REC || { cat "$OUT/record-$i.txt"; exit 1; }; sleep 0.05; done
  for _ in {1..200}; do [ "$(phase "$APP")" != paused ] || break; done
  { kill -9 $REC; wait $REC; } 2>/dev/null || true; REC=
  now="$(phase "$APP") $(phase "$DB")"; [[ $now != *paused* ]] || held=$((held + 1))
  sleep 6
  check "round $i, both run ($now just after the kill)" "running running" "$(phase "$APP") $(phase "$DB")"
done
echo "      killed while a machine stood still: $held of ${1:-10}"
URL="http://$(vx --json machine get "$APP" | jq -r '.shape.devices[] | select(.kind == "net") | .address'):8080"
check "the app answers" 200 "$(curl -s -m 10 -o /dev/null -w '%{http_code}' "$URL/verify")"
exit $fails
