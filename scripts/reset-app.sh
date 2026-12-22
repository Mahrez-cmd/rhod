#!/usr/bin/env bash
# Give tinybank fresh accounts and seq 0, by a stop and start of its machine.
set -euo pipefail
. "$(dirname "$0")/env.sh"
: "${MACHINE:?run scripts/start-app.sh first}"
vx machine stop "$MACHINE" --wait >/dev/null
vx machine start "$MACHINE" --wait >/dev/null
wait_verify
