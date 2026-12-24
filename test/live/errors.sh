#!/usr/bin/env bash
# Records tinybank with --proxy, and checks that the first 500 is saved at once and that this save and
# the one before it are still there, and enough to find the bug, after --keep has removed the others.
set -euo pipefail
. "$(dirname "$0")/../../scripts/env.sh"
: "${MACHINE:?run scripts/start-app.sh first}"
OUT="$ROOT/run/errors-test"; mkdir -p "$OUT"; RHOD="$ROOT/bin/rhod.ts"; T="$ROOT/run/timeline.json"; fails=0
PORT=8081 KEEP=4 BUG="${1:-$((250 + RANDOM % 100))}"   # saves of the first seconds are gone by the end
check() { if [ "$3" = "$2" ]; then echo "ok    $1: $3"; else echo "FAIL  $1: wanted $2, got $3"; fails=1; fi; }
REC= WATCH= LOAD=; trap 'kill $REC $WATCH $LOAD 2>/dev/null || true' EXIT

"$RHOD" close --all >/dev/null
"$ROOT/scripts/reset-app.sh" >/dev/null
"$RHOD" record --machine tinybank --every 5s --keep $KEEP --proxy $PORT > "$OUT/record.txt" 2>&1 & REC=$!
until grep -q ' saved rhod-' "$OUT/record.txt"; do kill -0 $REC || { cat "$OUT/record.txt"; exit 1; }; sleep 0.2; done
# It ends by itself: killed, it would leave a request behind that the recorder then cuts off as it stops.
rm -f "$OUT/enough"
( while [ ! -e "$OUT/enough" ]; do curl -s -m 10 -o /dev/null -w "%{http_code}\n" http://127.0.0.1:$PORT/verify || true; sleep 0.2; done ) > "$OUT/verify.txt" & WATCH=$!
"$ROOT/demo/load.ts" --url http://127.0.0.1:$PORT --count 900 --bug-at "$BUG" > "$OUT/load.txt" 2>&1 & LOAD=$!
if wait $LOAD; then load=0; else load=$?; fi; LOAD=
touch "$OUT/enough"; wait $WATCH; WATCH=
kill -INT $REC; if wait $REC; then code=0; else code=$?; fi; REC=

"$RHOD" list
check "transfers through the proxy all accepted" 0 "$load"
check "recorder exit code after Ctrl-C" 0 "$code"
check "/verify answers other than 200 and 500" 0 "$(grep -vcE '^(200|500)$' "$OUT/verify.txt" || true)"
check "error saves" '["500 on GET /verify"]' "$(jq -c '[.[].error | values]' "$T")"
check "saves kept, 4 and the 2 spared" $((KEEP + 2)) "$(jq length "$T")"
check "same saves in virtax" "$(jq -c '[.[].point] | sort' "$T")" "$(vx --json point list --machine "$MACHINE" | jq -c '[.points[].id] | sort')"
sent=$(jq -r --argjson s "$BUG" 'select(.seq == $s) | .sentAt' "$ROOT/run/requests.jsonl")
echo "      the save was asked for $(jq --argjson t "$sent" '[.[] | select(.error)][0].askedAt - $t' "$T") ms after the bad transfer was sent"

"$RHOD" bisect | tee "$OUT/bisect.txt"
check "it broke between saves 1 and 2" 1 "$(grep -cE '^It broke between save 1 .* and save 2 ' "$OUT/bisect.txt" || true)"
"$RHOD" blame | tee "$OUT/blame.txt"
check "the request, of those that the proxy wrote down" "$BUG" "$(grep -A1 '^Request [0-9]* triggers the failure' "$OUT/blame.txt" | sed -n 's/.*"POST \/transfer","seq":\([0-9]*\),.*/\1/p')"
check "copies left" 0 "$(vx --json machine list | jq '[.machines[] | select(.name | startswith("rhod-copy-"))] | length')"
exit $fails
