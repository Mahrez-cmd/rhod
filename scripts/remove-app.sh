#!/usr/bin/env bash
# Remove what start-app.sh made, by id, with the saves and copies rewind made of it.
# The base disk stays, to make the next tinybank from; --all removes that too.
set -euo pipefail
. "$(dirname "$0")/env.sh"
[ -f "$STATE" ] || { echo "nothing to remove"; exit 0; }
"$ROOT/bin/rewind.ts" close --all
if [ -n "${MACHINE:-}" ]; then
  for point in $(vx --json point list --machine "$MACHINE" --label rewind=record | jq -r '.points[].id'); do
    vx point remove "$point" >/dev/null
  done
  rm -f "$ROOT/run/timeline.json" "$ROOT/run/bisect.json"
  vx machine stop "$MACHINE" --wait || true
  vx machine remove "$MACHINE"; forget MACHINE
fi
if [ -n "${DISK:-}" ]; then vx disk remove "$DISK"; forget DISK; fi
if [ -n "${NET:-}" ]; then vx network remove "$NET"; forget NET; fi
if [ "${1:-}" = --all ] && [ -n "${BASE:-}" ]; then vx disk remove "$BASE"; forget BASE; fi
