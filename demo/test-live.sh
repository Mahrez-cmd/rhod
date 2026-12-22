#!/usr/bin/env bash
# Checks the running tinybank machine. Restarts its app (by a stop and start of
# the machine) so each check begins with fresh accounts.
set -euo pipefail
. "$(dirname "$0")/env.sh"
: "${MACHINE:?run demo/start-app.sh first}"
fails=0
check() { # NAME WANTED GOT
  if [[ "$3" == $2 ]]; then echo "ok    $1: $3"; else echo "FAIL  $1: wanted $2, got $3"; fails=1; fi
}
fresh() { vx machine stop "$MACHINE" --wait >/dev/null; vx machine start "$MACHINE" --wait >/dev/null; wait_verify >/dev/null; }

fresh
check "verify after start" '200 *' "$(ask GET /verify)"
T='{"seq":1,"from":3,"to":7,"amount":50}'
check "normal transfer" '200 *"applied":true*' "$(ask POST /transfer "$T")"
check "verify after transfer" '200 *' "$(ask GET /verify)"
check "same seq again" '200 *"applied":false*' "$(ask POST /transfer "$T")"
check "applied once" '200 {"balances":\[1000,1000,1000,950,1000,1000,1000,1050,1000,1000\],"lastSeq":1}' "$(ask GET /state)"
check "ledger file" '{"lastSeq":1,"balances":\[1000,1000,1000,950,*' "$(vx machine exec "$MACHINE" --no-terminal -- cat /data/ledger.json)"
fresh
check "planted bug, seq 1" '200 *"applied":true*' "$(ask POST /transfer '{"seq":1,"from":4,"to":2,"amount":137}')"
check "verify after bug" '500 *10137*' "$(ask GET /verify)"
fresh   # leave a healthy app behind
check "verify at the end" '200 *' "$(ask GET /verify)"
exit $fails
