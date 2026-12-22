#!/usr/bin/env bash
# Records the running tinybank for 2 minutes, with transfers going on, and checks the result.
set -euo pipefail
. "$(dirname "$0")/../../scripts/env.sh"
T="$ROOT/run/timeline.json"; OUT="$ROOT/run/record-test"; KEEP=10
: "${MACHINE:?run scripts/start-app.sh first}"
mkdir -p "$OUT"; fails=0
check() { if [ "$2" = "$3" ]; then echo "ok    $1: $3"; else echo "FAIL  $1: wanted $2, got $3"; fails=1; fi; }
free() { vx --json node get worker-0 | jq .poolFree; }

"$ROOT/scripts/reset-app.sh" >/dev/null
# Ask over the network, as a visitor would, with a new connection each time. Not through
# "vx machine tunnel": it refuses new connections for the instant a machine is being saved.
APP=http://$(vx --json machine get "$MACHINE" | jq -r '.shape.devices[] | select(.kind == "net") | .address'):8080
WATCH= LOAD= REC=
trap 'kill $WATCH $LOAD $REC 2>/dev/null || true' EXIT
before=$(free)
( while :; do curl -s -m 5 -o /dev/null -w '%{http_code} %{time_total} %{errormsg}\n' $APP/verify || true; sleep 0.04; done ) > "$OUT/verify.txt" & WATCH=$!
"$ROOT/demo/load.ts" --count 2300 --bug-at 0 > "$OUT/load.txt" 2>&1 & LOAD=$!
"$ROOT/bin/rewind.ts" record --machine tinybank --every 5s --keep $KEEP > "$OUT/record.txt" 2>&1 & REC=$!
sleep 120
kill -INT $REC; if wait $REC; then code=0; else code=$?; fi; REC=
kill $WATCH; wait $WATCH 2>/dev/null || true; WATCH=
if wait $LOAD; then load=0; else load=$?; fi; LOAD=

check "recorder exit code after Ctrl-C" 0 "$code"
check "saves in virtax" $KEEP "$(vx --json point list --machine "$MACHINE" | jq '.points | length')"
check "entries in timeline.json" $KEEP "$(jq length "$T")"
check "same saves in both" "$(vx --json point list --machine "$MACHINE" | jq -c '[.points[].id] | sort')" "$(jq -c '[.[].point] | sort' "$T")"
check "all ready, in time order" true "$(jq '(all(.[]; .status == "ready")) and ([.[].askedAt] | . == sort)' "$T")"
check "rewind list rows" "$((KEEP + 1))" "$("$ROOT/bin/rewind.ts" list | wc -l)"
check "/verify answers other than 200" 0 "$(grep -vc '^200 ' "$OUT/verify.txt" || true)"
check "all transfers accepted" 0 "$load"
awk '{n++; if ($2>m) m=$2} END {printf "      /verify asked %d times, slowest answer %.2f s\n", n, m}' "$OUT/verify.txt"
echo "      saves taken: $(grep -c ' saved rw-' "$OUT/record.txt"); change in pool use: $(( (before - $(free)) / 1000000 )) MB"
exit $fails
