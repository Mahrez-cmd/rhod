#!/usr/bin/env bash
# A real bug, from start to end: the official release of Dragonfly 2.2.1 in a new machine, ordinary clients that know nothing of Rhod, a
# recording, and the request that makes it count wrong, named only when replays end in what really happened, and tested on copies. Removes the machine again.
# Usage: ./hunt.sh [NAME]   (dragonfly-hunt; the name of the machine)
set -euo pipefail
cd "$(dirname "$0")"
. scripts/env.sh
export NAME="${1:-dragonfly-hunt}"
OUT=run/hunt; mkdir -p "$OUT"; RHOD=bin/rhod.ts PORT=8083 REC=
! vx --json machine list | jq -e --arg n "$NAME" '.machines[] | select(.name == $n)' >/dev/null || { echo "there is a machine called $NAME already; give another name" >&2; exit 2; }
trap '[ -z "$REC" ] || kill -INT "$REC" 2>/dev/null || true; scripts/redis-queue.sh remove' EXIT
step() { printf '\n== %s\n' "$1"; }

step "Start Dragonfly 2.2.1, as released, in the machine $NAME"
scripts/redis-queue.sh start alone 2> "$OUT/start.txt" || { cat "$OUT/start.txt"; exit 1; }

step "Record it, while five clients send ordinary requests"
"$RHOD" record --machine "$NAME" --every 1s --keep 20 --proxy $PORT --port 6379 > "$OUT/record.txt" 2>&1 & REC=$!
until grep -q ' saved rhod-' "$OUT/record.txt"; do kill -0 $REC 2>/dev/null || { cat "$OUT/record.txt"; exit 1; }; sleep 0.1; done
demo/plain-load.ts --url http://127.0.0.1:$PORT --count 330 > "$OUT/load.txt" || { cat "$OUT/load.txt"; exit 1; }
sleep 1.2; kill -INT $REC; wait $REC; REC=
echo "$(tail -1 "$OUT/load.txt"); $(grep -c ' saved rhod-' "$OUT/record.txt") saves"

step "Dragonfly says how many jobs wait. Is that so?"
ID=$(sed -n 's/^APP=//p' run/redis.env)
RHOD_URL="http://$(vx --json machine get "$ID" | jq -r '.shape.devices[] | select(.kind == "net") | .address'):6379" demo/lag-check.sh || true

step "Which request did it, and what else did it take? (rhod blame --state --verify)"
"$RHOD" blame --state demo/dragonfly-state.sh --verify --ways 4 --port 6379 --check demo/lag-check.sh | tee "$OUT/blame.txt"
grep -q '^REPRODUCIBLE' "$OUT/blame.txt"
