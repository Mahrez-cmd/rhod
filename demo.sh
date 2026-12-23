#!/usr/bin/env bash
# The whole story in one command: record tinybank, let the planted bug strike, find the
# moment and the request, and go back to before it. Makes a new tinybank each time.
# Usage: ./demo.sh [TRANSFERS]   (3600, which is 3 minutes)
set -euo pipefail
cd "$(dirname "$0")"
. scripts/env.sh
COUNT="${1:-3600}"
if ! [[ "$COUNT" =~ ^[0-9]+$ ]] || [ "$COUNT" -lt 200 ] || [ "$COUNT" -gt 3600 ]; then
  echo "usage: ./demo.sh [TRANSFERS]   from 200 to 3600, at 20 a second" >&2; exit 2
fi
KEEP=40   # a save every 5 s for 3 minutes, and a few to spare
OUT=run/demo; mkdir -p "$OUT"
REWIND=bin/rewind.ts

REC= LOAD= names=() times=() began=$SECONDS
finish() {
  [ -z "$LOAD" ] || kill "$LOAD" 2>/dev/null || true
  [ -z "$REC" ] || { kill -INT "$REC" 2>/dev/null && wait "$REC"; } || true
  "$REWIND" close --all >/dev/null || true
}
trap finish EXIT
trap 'exit 130' INT TERM
step() { step_end; names+=("$1"); since=$SECONDS; printf '\n== %s\n' "$1"; }
step_end() { [ ${#names[@]} = ${#times[@]} ] || times+=($((SECONDS - since))); }

step "Start a new tinybank"
scripts/remove-app.sh > "$OUT/remove.txt" 2>&1 || { cat "$OUT/remove.txt"; exit 1; }
unset NET DISK MACHINE
scripts/start-app.sh > "$OUT/start.txt" 2>&1 || { cat "$OUT/start.txt"; exit 1; }
. scripts/env.sh
BANK=http://$(vx --json machine get "$MACHINE" | jq -r '.shape.devices[] | select(.kind == "net") | .address'):8080
echo "/verify: $(curl -s -m 20 "$BANK/verify")"

step "Record it while $COUNT transfers go in"
"$REWIND" record --machine tinybank --every 5s --keep $KEEP > "$OUT/record.txt" 2>&1 & REC=$!
waited=0
until grep -q ' saved rw-' "$OUT/record.txt"; do
  kill -0 $REC 2>/dev/null || { cat "$OUT/record.txt"; exit 1; }
  # Every save failing would otherwise wait here for ever.
  [ $((waited += 1)) -lt 300 ] || { echo "no save in 60 s:" >&2; cat "$OUT/record.txt"; exit 1; }
  sleep 0.2
done
demo/load.ts --count "$COUNT" > "$OUT/load.txt" 2>&1 & LOAD=$!
until grep -q '^sending' "$OUT/load.txt"; do kill -0 $LOAD 2>/dev/null || break; sleep 0.2; done
while [ -t 1 ] && kill -0 $LOAD 2>/dev/null; do
  printf '\r%s of %s transfers, %s saves' "$(wc -l < run/requests.jsonl)" "$COUNT" "$(grep -c ' saved rw-' "$OUT/record.txt")"
  sleep 1
done
wait $LOAD || { cat "$OUT/load.txt"; exit 1; }
LOAD=
printf '\r%s transfers, %s saves          \n' "$COUNT" "$(grep -c ' saved rw-' "$OUT/record.txt")"
kill -INT $REC; wait $REC; REC=

step "Something is wrong"
echo "/verify: $(curl -s -m 20 -w ' (%{http_code})' "$BANK/verify" | tr -d '\n')"

step "When did it break? (rewind bisect)"
"$REWIND" bisect | tee "$OUT/bisect.txt"

step "Which request did it? (rewind blame)"
"$REWIND" blame | tee "$OUT/blame.txt"

step "Go back to just before it"
good=$(sed -n 's/^Last healthy moment: rewind open --index //p' "$OUT/bisect.txt")
"$REWIND" open --index "$good" --freeze | tee "$OUT/open.txt"
read -r copy address _ < "$OUT/open.txt"
"$REWIND" resume "$copy"
total=$(curl -s -m 30 "http://$address:8080/verify")
echo "The copy:     $total"
echo "The original: $(curl -s -m 20 "$BANK/verify")"
"$REWIND" close --all
step_end

planted=$(sed -n 's/.*bug at seq \([0-9]*\)$/\1/p' "$OUT/load.txt")
found=$(sed -n 's/^Seq \([0-9]*\) broke the data.*/\1/p' "$OUT/blame.txt")
printf '\n== Done in %s s\n' $((SECONDS - began))
for i in "${!names[@]}"; do printf '%5s s  %s\n' "${times[$i]}" "${names[$i]}"; done
printf '\nThe bug was planted at seq %s. rewind found seq %s.\n' "$planted" "${found:-none}"
[ "$planted" = "$found" ] && [ "$(jq .total <<< "$total")" = 10000 ]
