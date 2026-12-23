#!/usr/bin/env bash
# Times rewind bisect over 60 saves of tinybank, one copy at a time and four at once.
# Usage: bench/bisect.sh record   make a new recording (5 minutes)
#        bench/bisect.sh run [N]  time N bisects of each kind (10), in turns
#        bench/bisect.sh report   middle and slowest, from bench/results/bisect.jsonl
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/env.sh
SAVES=60 RAW=bench/results/bisect.jsonl

# Not `date`: the clock of a virtual machine can jump.
ms() { awk '{printf "%d", $1 * 1000}' /proc/uptime; }

record() {
  scripts/reset-app.sh >/dev/null
  bin/rewind.ts record --machine tinybank --every 5s --keep $SAVES > run/bench-record.txt 2>&1 & local rec=$!
  trap "kill -INT $rec 2>/dev/null || true" EXIT
  until grep -q ' saved rw-' run/bench-record.txt; do sleep 0.2; done
  demo/load.ts --count $(((SAVES - 1) * 100)) > run/bench-load.txt
  until [ "$(grep -c ' saved rw-' run/bench-record.txt)" -ge $SAVES ]; do sleep 0.5; done
  kill -INT $rec; wait $rec; trap - EXIT
  echo "$(jq length run/timeline.json) saves, $(grep -o 'bug at seq .*' run/bench-load.txt)"
}

run() {
  local bug sent want ways i start took out got
  [ "$(jq '[.[] | select(.status == "ready")] | length' run/timeline.json)" = $SAVES ] || { echo "run: $0 record" >&2; exit 1; }
  bug=$(sed -n 's/.*bug at seq //p' run/bench-load.txt)
  sent=$(jq -r --argjson s "$bug" 'select(.seq == $s) | .sentAt' run/requests.jsonl)
  want=$(jq -r --argjson t "$sent" '[.[] | select(.askedAt <= $t)] | length' run/timeline.json)
  : > $RAW
  for ((i = 1; i <= $1; i++)); do
    for ways in 1 4; do
      start=$(ms)
      out=$(bin/rewind.ts bisect --ways $ways)
      took=$(($(ms) - start))
      got=$(sed -n 's/^It broke between save \([0-9]*\) .*/\1/p' <<< "$out")
      jq -nc --argjson run $i --argjson ways $ways --argjson ms $took --argjson saves $SAVES \
        --argjson checks "$(grep -c '^save ' <<< "$out")" --argjson rounds "$(grep -c '^round ' <<< "$out" || true)" \
        --argjson copies "$(sed -n 's/^round [0-9]*: \([0-9]*\) .*/\1/p' <<< "$out" | sort -n | tail -1 | grep . || echo 1)" \
        --argjson right "$([ "$got" = "$want" ] && echo true || echo false)" \
        '{run: $run, ways: $ways, ms: $ms, saves: $saves, checks: $checks, copies: $copies, right: $right} + (if $ways > 1 then {rounds: $rounds} else {} end)' | tee -a $RAW
    done
  done
}

report() {
  jq -sr 'group_by(.ways)[] | (map(.ms) | sort) as $t | ($t | length) as $n
    | "--ways \(.[0].ways): \($n) runs, middle \((($t[(($n - 1) / 2) | floor] + $t[($n / 2) | floor]) / 200 | round) / 10) s, slowest \(($t[-1] / 100 | round) / 10) s, "
      + "\(.[0].checks) checks, at most \(map(.copies) | max) at once, right \(map(select(.right)) | length) of \($n)"' $RAW
}

case "${1:-}" in
  record) record ;;
  run) run "${2:-10}"; report ;;
  report) report ;;
  *) sed -n '2,6p' "$0"; exit 2 ;;
esac
