#!/usr/bin/env bash
# Far more saves than the 63 that Virtax 0.1.19 takes, so it needs 0.1.20 or later. Two recordings of tinybank behind the proxy, a save a second:
#   all    every save is kept, until the recorder stops because the storage runs low. The bug comes after the 63rd save. Copies of early and
#          late saves have to hold exactly the transfers that the machine had got, and are timed; the machine has to go on.
#   few    the newest 10 are kept, with an error early on, whose save has to outlive the rest.
# In both, blame has to name the planted transfer. It uses up most of the pool for a while: for a cluster of its own. About 8 minutes.
# Usage: long.sh [MOST]   (400: the most saves of each recording)
set -euo pipefail
. "$(dirname "$0")/../../scripts/env.sh"
MOST="${1:-400}"; OUT="$ROOT/run/long-test"; mkdir -p "$OUT"; RHOD="$ROOT/bin/rhod.ts"; T="$ROOT/run/timeline.json" LOG="$ROOT/run/recorded.jsonl"; fails=0
URL=http://127.0.0.1:8081 REC= LOAD=
trap 'for p in $REC $LOAD; do kill "$p" 2>/dev/null || true; done; "$ROOT/scripts/remove-app.sh" >/dev/null' EXIT
room() { echo $(( $(vx --json node get worker-0 | jq .poolFree) - $(vx --json cluster pool | jq .reserve) )); }
saved() { grep -c ' saved rhod-' "$OUT/$1-record.txt" || true; }

record() { # NAME KEEP BUG: ends when the recorder stops or MOST saves are made; the load goes on for a while after that
  local name=$1 bug=$3 asked=
  (unset MACHINE DISK NET; "$ROOT/scripts/start-app.sh") > "$OUT/start.txt" 2>&1 || { cat "$OUT/start.txt"; exit 1; }
  . "$STATE"
  "$RHOD" record --machine "$MACHINE" --every 1s --keep "$2" --proxy 8081 > "$OUT/$name-record.txt" 2>&1 & REC=$!
  until grep -q ' saved rhod-' "$OUT/$name-record.txt"; do kill -0 $REC || { cat "$OUT/$name-record.txt"; exit 1; }; sleep 0.1; done
  "$ROOT/demo/load.ts" --url $URL --count 100000 --rate 20 --bug-at "$bug" > "$OUT/$name-load.txt" 2>&1 & LOAD=$!
  : > "$OUT/$name-room.jsonl"
  while [ "$(saved "$name")" -lt "$MOST" ] && ! grep -q 'stopping:' "$OUT/$name-record.txt"; do
    kill -0 $REC || { cat "$OUT/$name-record.txt"; exit 1; }
    echo "{\"saves\":$(saved "$name"),\"room\":$(room)}" >> "$OUT/$name-room.jsonl"
    if [ "$name" = few ] && [ -z "$asked" ] && grep -q 'planted bad transfer' "$OUT/$name-load.txt"; then asked=1; curl -s -m 10 $URL/verify > /dev/null; fi
    sleep 0.3
  done
  # The machine must not stand still, whatever made the recording end.
  sleep 3; local before now; before=$(curl -s -m 5 $URL/state | jq .lastSeq); sleep 3; now=$(curl -s -m 5 $URL/state | jq .lastSeq)
  check "$name, the app goes on after $(saved "$name") saves" yes "$([ "${now:-0}" -gt "${before:-0}" ] && echo yes || echo "no: $before, then $now")"
  echo "room left: $(($(room) / 1048576)) MiB"
  kill -INT $LOAD; wait $LOAD || true; LOAD=; kill -INT $REC; wait $REC; REC=
  grep -vE ' saved rhod-' "$OUT/$name-record.txt" || true
  check "$name, never started over" 0 "$(grep -c 'starting over' "$OUT/$name-record.txt" || true)"
  check "$name, more than 63 saves" yes "$([ "$(jq '.[-1].layers' "$T")" -gt 63 ] && echo yes || echo no)"
  jq -s --arg name "$name" '[.[1:], .[:-1]] | transpose | map({saves: .[0].saves, by: (.[1].room - .[0].room)}) | {recording: $name, mostTakenBetweenTwoLooksMiB: (map(.by) | max / 1048576 | round)}' -c "$OUT/$name-room.jsonl"
  sed -n 's/.*ready in \([0-9]*\) ms.*/\1/p' "$OUT/$name-record.txt" | jq -sc '{readyMs: {first60: (.[:60] | sort | [.[length / 2 | floor], .[-1]]), after60: (.[60:] | sort | [.[length / 2 | floor], .[-1]])}, are: "median, slowest"}'
}

# SAVE: opens a copy of it. Its last transfer has to be the last one recorded up to that save. Prints the time until the copy answers.
look() {
  local row=$1 holds want at got start
  holds=$(jq --argjson r "$row" '.[$r - 1].holds' "$T")
  want=$(jq -r --argjson h "$holds" 'select(.seq <= $h and .raw != null and .url == "/transfer") | .raw | @base64d | fromjson | .seq' "$LOG" | tail -1)
  start=${EPOCHREALTIME/[.,]/}
  at=$("$RHOD" open --index "$row" | sed -n 's/^rhod-copy-1  \([0-9.]*\) .*/\1/p')
  got=$(curl -s -m 5 --retry 50 --retry-connrefused --retry-delay 0 "http://$at:8080/state" | jq .lastSeq)
  echo "{\"save\":$row,\"ms\":$(( (${EPOCHREALTIME/[.,]/} - start) / 1000 ))}" >> "$OUT/open.jsonl"
  check "save $row holds the transfers up to" "$want" "$got"
  "$RHOD" close --all >/dev/null
}
blame() { # NAME BUG
  local seq
  "$ROOT/scripts/clock.sh" "$OUT/$1-blame.txt" "$RHOD" blame || true
  seq=$(jq -r --argjson b "$2" 'select(.raw != null and .url == "/transfer" and (.raw | @base64d | fromjson | .seq) == $b) | .seq' "$LOG" | head -1)
  check "$1, the request" "$seq" "$(sed -nE 's/^ *[0-9.]+ +Request ([0-9]+) triggers the failure.*/\1/p' "$OUT/$1-blame.txt")"
}

record all 1000 1400
check "all, every save is still there" "$(saved all)" "$(jq '[.[] | select(.status == "ready")] | length' "$T")"
n=$(jq length "$T"); : > "$OUT/open.jsonl"
for turn in 1 2 3 4 5; do for row in 3 30 62 $(((62 + n) / 2)) "$n"; do look "$row"; done; done
jq -sc 'group_by(.save)[] | {save: .[0].save, answersAfterMs: (map(.ms) | sort | {median: .[length / 2 | floor], slowest: .[-1]})}' "$OUT/open.jsonl"
blame all 1400
"$ROOT/scripts/remove-app.sh" >/dev/null; forget MACHINE; unset MACHINE DISK NET

record few 10 300
check "few, the save of the error is still there" 1 "$(jq '[.[] | select(.error and .status == "ready")] | length' "$T")"
check "few, it is one of the first 60" yes "$(jq -r 'if ([.[] | select(.error)][0].layers) <= 60 then "yes" else "no" end' "$T")"
blame few 300
exit $fails
