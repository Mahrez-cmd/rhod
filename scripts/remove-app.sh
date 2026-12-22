#!/usr/bin/env bash
# Remove only what start-app.sh made, by id.
set -euo pipefail
. "$(dirname "$0")/env.sh"
[ -f "$STATE" ] || { echo "nothing to remove"; exit 0; }
if [ -n "${MACHINE:-}" ]; then
  vx machine stop "$MACHINE" --wait || true
  vx machine remove "$MACHINE"; sed -i '/^MACHINE=/d' "$STATE"
fi
if [ -n "${DISK:-}" ]; then vx disk remove "$DISK"; sed -i '/^DISK=/d' "$STATE"; fi
if [ -n "${NET:-}" ]; then vx network remove "$NET"; sed -i '/^NET=/d' "$STATE"; fi
rm "$STATE"
