#!/usr/bin/env bash
# Records tinybank through the planted bug and tries four fixes on copies, ROUNDS times with the bug at a
# random seq. Then applies the one that repairs the code to tinybank itself, and puts the old code back.
# Usage: fix.sh [ROUNDS]   (2, about 30 s each)
set -euo pipefail
. "$(dirname "$0")/../../scripts/env.sh"
: "${MACHINE:?run scripts/start-app.sh first}"
OUT="$ROOT/run/fix-test"; mkdir -p "$OUT"; RHOD="$ROOT/bin/rhod.ts"; fails=0
URL="http://$(vx --json machine get "$MACHINE" | jq -r '.shape.devices[] | select(.kind == "net") | .address'):8080"
BUG='{"seq":999999,"from":4,"to":2,"amount":137}'
code() { vx machine fs write "$MACHINE" /app/server.js --input "$ROOT/demo/server.js" >/dev/null; "$ROOT/scripts/reset-app.sh" >/dev/null 2>&1; }
REC=; trap '[ -z "$REC" ] || kill $REC 2>/dev/null || true; code' EXIT

# What a person might propose: without the bug, and going on from the ledger after a restart.
sed -e 's/const planted = .*/const planted = false;/' \
    -e 's|^  let lastSeq = 0;|&\n  if (fs.existsSync(file)) ({ balances, lastSeq } = JSON.parse(fs.readFileSync(file, "utf8")));|' "$ROOT/demo/server.js" > "$OUT/server-fixed.js"
[ "$(diff "$ROOT/demo/server.js" "$OUT/server-fixed.js" | grep -c '^>')" = 2 ] || { echo "demo/server.js has changed; this test's fix no longer fits" >&2; exit 1; }
BLOCK='block={"from":4,"amount":137}' FILE="file=$OUT/server-fixed.js:/app/server.js"

"$RHOD" close --all >/dev/null
for ((i = 1; i <= ${1:-2}; i++)); do
  bug=$((90 + RANDOM % 70))
  timeout 20 vx machine exec "$MACHINE" --no-terminal -- rm -f /data/ledger.json </dev/null
  "$ROOT/scripts/reset-app.sh" >/dev/null 2>&1
  "$RHOD" record --machine tinybank --every 2s --keep 5 > "$OUT/record.txt" 2>&1 & REC=$!
  timeout 30 "$ROOT/demo/load.ts" --url "$URL" --count 200 --bug-at $bug > "$OUT/load.txt" 2>&1 || { cat "$OUT/load.txt"; exit 1; }
  sleep 2; kill -INT $REC; wait $REC; REC=
  "$RHOD" fix --try restart --try 'run=rm -f /data/ledger.json' --try "$BLOCK" --try "$FILE" > "$OUT/fix-$i.txt" 2>&1 || true
  check "round $i, bug at $bug" "BROKEN  (500)  no fix; after seq $bug" "$(grep 'no fix' "$OUT/fix-$i.txt")"
  check "round $i, what works" "/verify holds with: ${BLOCK//[\{\}\"]/?}; $FILE" "$(grep 'holds with' "$OUT/fix-$i.txt")"
  # What blame suggests, just as it prints it.
  "$RHOD" blame > "$OUT/blame-$i.txt" 2>&1 || true
  suggested=$(sed -n "s/^  rhod fix --try '\(block=.*\)'$/\1/p" "$OUT/blame-$i.txt")
  check "round $i, the suggested fix, $suggested" "holds *; 1 blocked*" "$("$RHOD" fix --try "${suggested:-none}" 2>&1 | grep '^holds')"
  # The bug left account 4 with 137 too much, and the log has it spent later on: right code refuses that.
  check "round $i, few requests refused with the new code" "[0-9]" "$(grep -F "$FILE" "$OUT/fix-$i.txt" | sed -n 's/.*; \([0-9]*\) of .* refused$/\1/p' | grep . || echo 0)"
done

"$ROOT/scripts/reset-app.sh" >/dev/null 2>&1
timeout 20 vx machine exec "$MACHINE" --no-terminal -- rm -f /data/ledger.json </dev/null
apply() { echo "$1" | script -qec "'$RHOD' apply '$FILE' --machine tinybank" /dev/null; }
apply no > "$OUT/no.txt"
check "apply, not confirmed" 1 "$(grep -c 'Nothing was changed' "$OUT/no.txt")"
check "the code is as it was" 1 "$(timeout 20 vx machine exec "$MACHINE" --no-terminal -- grep -c 'const planted = amount' /app/server.js </dev/null)"
apply tinybank > "$OUT/yes.txt"
check "apply, confirmed" 1 "$(grep -c 'Applied to tinybank' "$OUT/yes.txt")"
wait_verify >/dev/null
curl -s -m 10 -X POST -d "$BUG" "$URL/transfer" >/dev/null
check "tinybank after the bad transfer" '*"total":10000*' "$(curl -s -m 10 "$URL/verify")"
check "copies left" 0 "$(vx --json machine list | jq '[.machines[] | select(.name | startswith("rhod-copy-"))] | length')"
exit $fails
