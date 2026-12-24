#!/usr/bin/env bash
# Causes ordinary faults in copies of tinybank, and of the bank of two machines, ROUNDS times with new
# recordings, and checks which break them. Usage: whatif.sh [ROUNDS]   (1, about a minute each)
set -euo pipefail
. "$(dirname "$0")/../../scripts/env.sh"
: "${MACHINE:?run scripts/start-app.sh first}"
OUT="$ROOT/run/whatif-test"; mkdir -p "$OUT"; RHOD="$ROOT/bin/rhod.ts"; fails=0
REC=; trap '[ -z "$REC" ] || kill $REC 2>/dev/null || true; "$ROOT/scripts/split-bank.sh" remove' EXIT

hunt() { # NAME MACHINE-ID MACHINES...
  local name=$1 url first; url="http://$(vx --json machine get "$2" | jq -r '.shape.devices[] | select(.kind == "net") | .address'):8080"; shift 2
  first=$(date +%s%3N)   # saves of an earlier recording may be listed before this one's
  "$RHOD" record "${@/#/--machine=}" --every 2s --keep 5 > "$OUT/record.txt" 2>&1 & REC=$!
  timeout 30 "$ROOT/demo/load.ts" --url "$url" --count 100 --bug-at 0 > "$OUT/load.txt" 2>&1 || { cat "$OUT/load.txt"; exit 1; }
  kill -INT $REC; wait $REC; REC=
  first=$(jq --argjson t "$first" '[.[] | select(.askedAt < $t)] | length + 1' "$ROOT/run/timeline.json")
  "$RHOD" whatif --index "$first" > "$OUT/$name.txt" 2>&1 || true
}
for ((i = 1; i <= ${1:-1}; i++)); do
  "$ROOT/scripts/reset-app.sh" >/dev/null 2>&1
  hunt "one-$i" "$MACHINE" tinybank
  check "round $i, one machine" '/verify held through every fault.' "$(tail -1 "$OUT/one-$i.txt")"
  check "round $i, one machine, full disk" '*healthy*requests refused' "$(grep '^full disk' "$OUT/one-$i.txt")"
  "$ROOT/scripts/split-bank.sh" start >/dev/null 2>&1
  hunt "two-$i" "$(sed -n 's/^APP=//p' "$ROOT/run/split.env")" splitbank splitbank-db
  # At times losing its network breaks it too: when the answer to a transfer is lost, the app gives that transfer up, and the
  # database has it. Not planted; it depends on the moment.
  check "round $i, two machines" '/verify fails after: crash and restart, splitbank; crash and restart, splitbank-db?(; no network for 3 s, splitbank)' "$(tail -1 "$OUT/two-$i.txt")"
done
check "copies left" 0 "$(vx --json machine list | jq '[.machines[] | select(.name | startswith("rhod-copy-"))] | length')"
exit $fails
