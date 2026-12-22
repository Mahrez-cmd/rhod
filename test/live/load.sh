#!/usr/bin/env bash
# Runs the load generator against the running tinybank machine, with and without the bug.
set -euo pipefail
. "$(dirname "$0")/../../scripts/env.sh"
LOG="$ROOT/run/requests.jsonl"
fails=0
run() { # BUG_AT WANTED_VERIFY
  "$ROOT/scripts/reset-app.sh" >/dev/null
  "$ROOT/demo/load.ts" --count 200 --bug-at "$1"
  local v; v=$(ask GET /verify)
  if [[ "$v" == $2 ]]; then echo "ok    bug-at $1: verify $v"; else echo "FAIL  bug-at $1: wanted $2, got $v"; fails=1; fi
  if jq -se --argjson bug "$1" 'length == 200 and [.[].seq] == [range(1;201)] and all(.[]; .status == 200 and .body.seq == .seq)
      and ([.[].sentAt] | . == sort)
      and [.[] | select(.body.from == 4 and .body.amount == 137) | .seq] == (if $bug == 0 then [] else [$bug] end)' "$LOG" >/dev/null
  then echo "ok    bug-at $1: log has 200 lines in order"; else echo "FAIL  bug-at $1: log is wrong"; fails=1; fi
}
run 150 '500 *10137*'
run 0 '200 *'
"$ROOT/scripts/reset-app.sh" >/dev/null   # leave a healthy app behind
exit $fails
