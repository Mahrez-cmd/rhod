#!/usr/bin/env bash
# Runs a command and puts the seconds since its start before every line that it prints, here and in a file. Ends with the command's exit code.
# Usage: scripts/clock.sh FILE COMMAND [ARGUMENTS]
set -uo pipefail
file=${1:?which file?}; shift
mkdir -p "$(dirname "$file")"
start=${EPOCHREALTIME/[.,]/}
"$@" 2>&1 | while IFS= read -r line || [ -n "$line" ]; do
  t=$(( (${EPOCHREALTIME/[.,]/} - start) / 100000 ))
  printf '%4d.%d  %s\n' $((t / 10)) $((t % 10)) "$line"
done | tee "$file"
exit "${PIPESTATUS[0]}"
