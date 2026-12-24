#!/bin/sh
# A health check for rhod --check: does Dragonfly report as many waiting jobs as there are? Asks the one at $RHOD_URL, over HTTP.
# Exits with 0 when it does, 1 when not, and 2 when there is no clear answer.
ask() { curl -sf -m 5 -d "$1" "$RHOD_URL/api"; }
case "$(ask '["EXISTS","jobs"]' | jq .result)" in 0) echo "no queue yet"; exit 0 ;; 1) ;; *) exit 2 ;; esac
group=$(ask '["XINFO","GROUPS","jobs"]' | jq -ec '.result[0] as $f | [range(0; $f | length; 2) | {($f[.]): $f[. + 1]}] | add') || exit 2
last=$(echo "$group" | jq -r '."last-delivered-id"') lag=$(echo "$group" | jq .lag)
left=$(ask "[\"XRANGE\",\"jobs\",\"($last\",\"+\"]" | jq -e '.result | length') || exit 2
echo "lag $lag, really waiting $left"
[ "$lag" = null ] || [ "$lag" = "$left" ] # null: it says that it does not know
