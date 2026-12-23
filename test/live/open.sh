#!/usr/bin/env bash
# Records tinybank while the planted bug happens, then opens copies from before it.
set -euo pipefail
. "$(dirname "$0")/../../scripts/env.sh"
: "${MACHINE:?run scripts/start-app.sh first}"
OUT="$ROOT/run/open-test"; mkdir -p "$OUT"; REWIND="$ROOT/bin/rewind.ts"; fails=0
check() { if [[ "$3" == $2 ]]; then echo "ok    $1: $3"; else echo "FAIL  $1: wanted $2, got $3"; fails=1; fi; }
address() { vx --json machine list | jq -r --arg n "$1" '.machines[] | select(.name == $n) | .shape.devices[] | select(.kind == "net") | .address'; }
get() { curl -s -m "${2:-5}" -w ' %{http_code}' "http://$1" | tr -d '\n' || true; }
machine_id() { vx machine exec "$1" --no-terminal -- cat /etc/machine-id </dev/null; }
# Can the machine $1 open a connection to $2, port $3?
reaches() {
  timeout 20 vx machine exec "$1" --no-terminal -- node -e '
    const s = require("net").connect({ host: process.argv[1], port: Number(process.argv[2]), timeout: 3000 });
    const end = (text) => { console.log(text); process.exit(0); };
    s.on("connect", () => end("yes")).on("timeout", () => end("no")).on("error", () => end("no"));' "$2" "$3" </dev/null
}
REC=; trap '[ -z "$REC" ] || kill $REC 2>/dev/null || true; "$REWIND" close --all >/dev/null || true' EXIT

"$REWIND" close --all >/dev/null
"$ROOT/scripts/reset-app.sh" >/dev/null
give_machine_id
"$ROOT/demo/load.ts" --count 300 --bug-at 250 > "$OUT/load.txt" 2>&1 & LOAD=$!
sleep 3
"$REWIND" record --machine tinybank --every 5s --keep 4 > "$OUT/record.txt" 2>&1 & REC=$!
wait $LOAD
until [ "$(grep -c ' saved rw-' "$OUT/record.txt")" -ge 4 ]; do sleep 0.5; done
kill -INT $REC; wait $REC; REC=

BANK=$(address tinybank):8080
check "original is broken" '*10137*500' "$(get "$BANK/verify")"
"$REWIND" open --index 1 | tee "$OUT/open.txt"
C1=$(awk 'NR==1 {print $1}' "$OUT/open.txt"); A1=$(awk 'NR==1 {print $2}' "$OUT/open.txt"):8080
check "copy from before the bug is healthy" '*10000*200' "$(get "$A1/verify")"
was=$(get "$BANK/state" | grep -o '"lastSeq":[0-9]*' | cut -d: -f2); is=$(get "$A1/state" | grep -o '"lastSeq":[0-9]*' | cut -d: -f2)
check "copy is at an earlier seq ($is, original $was)" 1 "$(( is > 0 && is < was ))"
ID=$(vx --json machine list | jq -r --arg n "$C1" '.machines[] | select(.name == $n) | .id')
a=$(machine_id "$MACHINE"); b=$(machine_id "$ID")
check "both have a machine id, and they differ" 1 "$([ ${#a} = 32 ] && [ ${#b} = 32 ] && [ "$a" != "$b" ] && echo 1 || echo 0)"

"$REWIND" open --index 2 --freeze | tee "$OUT/open2.txt"
C2=$(awk 'NR==1 {print $1}' "$OUT/open2.txt"); A2=$(awk 'NR==1 {print $2}' "$OUT/open2.txt"):8080
get "$A2/verify" 30 > "$OUT/frozen.txt" & ASK=$!
sleep 3
check "a request to the frozen copy waits" yes "$(kill -0 $ASK 2>/dev/null && echo yes || echo no)"
"$REWIND" resume "$C2"
wait $ASK
check "and is answered after resume" '*10000*200' "$(cat "$OUT/frozen.txt")"
check "original is unchanged" '*10137*500' "$(get "$BANK/verify")"

ID2=$(vx --json machine list | jq -r --arg n "$C2" '.machines[] | select(.name == $n) | .id')
check "the original reaches the outside" yes "$(reaches "$MACHINE" 1.1.1.1 443)"
check "a copy reaches the outside" no "$(reaches "$ID" 1.1.1.1 443)"
check "a copy reaches the original" no "$(reaches "$ID" "${BANK%:*}" 8080)"
check "a copy reaches another copy" no "$(reaches "$ID" "${A2%:*}" 8080)"
check "a copy reaches itself" yes "$(reaches "$ID2" 127.0.0.1 8080)"

"$REWIND" close --all
check "copy networks left" 0 "$(vx --json network list | jq '[.networks[] | select(.labels.rewind == "copy")] | length')"
check "copies left" 0 "$(vx --json machine list | jq '[.machines[] | select(.name | startswith("rw-copy-"))] | length')"
check "copy disks left" 0 "$(vx --json disk list | jq '[.disks[] | select(.labels.rewind == "copy")] | length')"
exit $fails
