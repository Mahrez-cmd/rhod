#!/bin/sh
# For rhod blame --state: what the Dragonfly at $RHOD_URL holds, as text, the same for two that hold the same. Every key with its value; of a stream
# every entry in its order, its counters, and what each group and each reader has been given. Left out is what comes from the clock and so
# is new in every replay: the ids of entries (their place in the stream stands for them) and how long ago a reader was there.
# A key of another type than string or stream ends it with 2: better no answer than one that leaves something out unsaid.
set -e
ask() { curl -sf -m 10 -d "$1" "$RHOD_URL/api" | jq -ec '.result'; }
maps='def m: . as $f | [range(0; length; 2) | {($f[.]): $f[. + 1]}] | add;'
ask '["KEYS","*"]' | jq -r 'sort[]' | while IFS= read -r key; do
  k=$(jq -nc --arg k "$key" '$k')
  case "$(ask "[\"TYPE\",$k]")" in
    '"string"') echo "$k = $(ask "[\"GET\",$k]")" ;;
    '"stream"')
      entries=$(ask "[\"XRANGE\",$k,\"-\",\"+\"]")
      echo "$k: $(ask "[\"XINFO\",\"STREAM\",$k]" | jq -c "$maps"' m | {length, "entries-added"}')"
      echo "$entries" | jq -r --arg k "$k" 'to_entries[] | "\($k) entry \(.key + 1): \(.value[1] | tojson)"'
      ask "[\"XINFO\",\"GROUPS\",$k]" | jq -c ".[] | $maps m" | while IFS= read -r g; do
        name=$(echo "$g" | jq -c .name) last=$(echo "$g" | jq -c '"(" + ."last-delivered-id"')
        after=$(ask "[\"XRANGE\",$k,$last,\"+\"]" | jq length)
        echo "$k group $name: $(echo "$g" | jq -c --argjson after "$after" '{pending, "entries-read", lag, "entries after the last one read": $after}')"
        ask "[\"XINFO\",\"CONSUMERS\",$k,$name]" | jq -r --arg w "$k group $name" ".[] | $maps"' m | "\($w) reader \(.name | tojson): \(.pending) pending"'
        # Of what was given out, those that are still in the stream, by their place, and how many are not.
        ask "[\"XPENDING\",$k,$name,\"-\",\"+\",\"100000\"]" | jq -r --argjson e "$entries" --arg w "$k group $name" \
          '($e | to_entries | map({(.value[0]): (.key + 1)}) | add // {}) as $at | "\($w) given out: entries \([.[] | $at[.[0]] // empty] | tojson), \([.[] | select($at[.[0]] == null)] | length) no longer there, times \([.[][3]] | tojson)"'
      done ;;
    *) echo "$key is of a type that this script does not read" >&2; exit 2 ;;
  esac
done
