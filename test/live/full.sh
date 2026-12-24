#!/usr/bin/env bash
# Records tinybank through the proxy while the disk that rhod writes to is full for some seconds: every client has to get its answer all the
# same, the recorder has to go on, and a replay across the gap has to say that requests are missing.
# The disk is a small one in memory, mounted for this with sudo. Usage: full.sh [ROUNDS]   (1, about 20 s each)
set -euo pipefail
. "$(dirname "$0")/../../scripts/env.sh"
: "${MACHINE:?run scripts/start-app.sh first}"
OUT="$ROOT/run/full-test"; DISK="$OUT/disk"; mkdir -p "$DISK"; RHOD="$ROOT/bin/rhod.ts"; fails=0
export RHOD_TIMELINE="$DISK/timeline.json"
REC=; mounted=
clean() { [ -z "$REC" ] || kill "$REC" 2>/dev/null || true; [ -z "$mounted" ] || sudo -n umount -l "$DISK"; }
trap clean EXIT

for ((i = 1; i <= ${1:-1}; i++)); do
  "$ROOT/scripts/reset-app.sh" > "$OUT/reset.txt" 2>&1
  sudo -n mount -t tmpfs -o size=1m,uid="$(id -u)",mode=700 tmpfs "$DISK"; mounted=1
  "$RHOD" record --machine tinybank --every 2s --keep 20 --proxy 8081 > "$DISK/record.txt" 2>&1 & REC=$! # its output is on the full disk too
  until grep -q ' saved rhod-' "$DISK/record.txt"; do kill -0 $REC; sleep 0.1; done
  "$ROOT/demo/load.ts" --url http://127.0.0.1:8081 --count 280 > "$OUT/load.txt" 2>&1 & LOAD=$!
  sleep 3; dd if=/dev/zero of="$DISK/filler" bs=4k 2>/dev/null || true
  check "round $i, room on the disk" 0 "$(df --output=avail "$DISK" | tail -1 | tr -d ' ')"
  sleep 5; rm "$DISK/filler"
  loaded=0; wait $LOAD || loaded=$?
  check "round $i, the load, every request of which needs an answer" 0 $loaded
  sleep 2.5
  check "round $i, the recorder still runs" yes "$(kill -0 $REC 2>/dev/null && echo yes || echo no)"
  kill -INT $REC; ended=0; wait $REC || ended=$?; REC=
  check "round $i, how it ended" 0 $ended
  at=$(vx --json machine get "$MACHINE" | jq -r '.shape.devices[] | select(.kind == "net") | .address')
  check "round $i, requests that the app got" 280 "$(curl -s -m 10 "http://$at:8080/state" | jq .lastSeq)"
  written=$(jq -Rr 'fromjson? | select(.sentAt and .method == "POST") | .seq' "$DISK/recorded.jsonl" | wc -l)
  check "round $i, some requests are missing in the recording" yes "$([ "$written" -lt 280 ] && [ "$written" -gt 50 ] && echo yes || echo "no: $written of 280")"
  read -r first last < <(jq -r 'to_entries | map(select(.value.holds != null).key + 1) | "\(first) \(last)"' "$RHOD_TIMELINE") # of this recording
  check "round $i, a replay across the gap says so" "*missing in the recording*" "$("$RHOD" blame --good "$first" --bad "$last" 2>&1 | grep '^warning' || true)"
  cp "$DISK/record.txt" "$OUT/record-$i.txt"
  sudo -n umount "$DISK"; mounted=
done
check "copies left" 0 "$(vx --json machine list | jq '[.machines[] | select(.name | startswith("rhod-copy-"))] | length')"
exit $fails
