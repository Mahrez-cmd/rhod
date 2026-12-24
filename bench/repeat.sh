#!/usr/bin/env bash
# Repeats live tests, to put numbers on how often Rhod is right.
# Usage: bench/repeat.sh TEST [BATCHES]   5 batches of 10 rounds of test/live/TEST.sh: disk, group, whatif, fix, redis, dragonfly, plain, verified, matched or answers;
#                                         or of bench/times.ts: times
#        bench/repeat.sh report           how often each check held, with a 95% confidence interval
# Every check of every round is added to bench/results/rounds.jsonl, and so is how each batch ended, whether good or bad.
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/env.sh
ALL="$ROOT/bench/results/rounds.jsonl"

report() { # Wilson's interval, which also holds near 0 and 100%
  jq -sr 'def pct: . * 1000 | round / 10;
    (map(select(.batch)) | group_by(.test)[] | "\(.[0].test): \(length) batches, \(map(select(.exit != 0)) | length) of them with a failed check or stopped early"),
    "\n| Test | Check | Held | 95% interval |\n| - | - | - | - |",
    (map(select(.what)) | group_by([.test, (.what | gsub("[0-9]+"; "N") | sub("\\(.*\\)"; "(...)"))])[]
      | length as $n | (map(select(.ok)) | length) as $k | ($k / $n) as $p | 3.8416 as $z
      | (($p + $z / (2 * $n)) / (1 + $z / $n)) as $mid
      | ((($p * (1 - $p) + $z / (4 * $n)) * $z / $n | sqrt) / (1 + $z / $n)) as $half
      | "| \(.[0].test) | \(.[0].what | gsub("[0-9]+"; "N") | sub("\\(.*\\)"; "(...)")) | \($k) of \($n) | \([$mid - $half, 0] | max | pct) to \([$mid + $half, 1] | min | pct)% |")' "$ALL"
}

run() { # TEST BATCHES
  local b exit start
  for ((b = 1; b <= $2; b++)); do
    # A new tinybank: the old one's saves have left part of the pool in use.
    scripts/remove-app.sh >/dev/null 2>&1; env -u MACHINE -u DISK -u NET scripts/start-app.sh >/dev/null 2>&1
    start=$SECONDS exit=0
    if [ "$1" = times ]; then for _ in {1..10}; do bench/times.ts || exit=1; done
    else RAW="$ALL" test/live/"$1".sh 10 || exit=$?; fi
    jq -nc --arg test "$1" --argjson batch $b --argjson exit $exit --argjson seconds $((SECONDS - start)) \
      --argjson mains "$(cat /sys/class/power_supply/A*/online 2>/dev/null | head -1 | grep . || echo null)" --arg code "$(git rev-parse --short HEAD)" \
      '{at: (now | todate), test: $test, batch: $batch, exit: $exit, seconds: $seconds, mains: $mains, code: $code}' | tee -a "$ALL"
  done
}
case "${1:-}" in
  report) report ;;
  disk | group | whatif | fix | redis | dragonfly | plain | verified | matched | answers | times) run "$1" "${2:-5}" ;;
  *) sed -n '3,6s/^# //p' "$0" >&2; exit 2 ;;
esac
