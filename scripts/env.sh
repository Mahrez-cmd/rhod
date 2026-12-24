# Shared settings, sourced by the other scripts.
export PATH="$HOME/.local/bin:$PATH"
[ -n "${VIRTAX_API:-}" ] || { echo "Rhod does not know your cluster: export VIRTAX_API=ADDRESS, where its API answers" >&2; exit 1; }
export VIRTAX_API
if [ -z "${VIRTAX_API_KEY:-}" ]; then
  VIRTAX_API_KEY=$(cat "$HOME/virtax-one/.virtax-state/api-key" 2>/dev/null) ||
    { echo "there is no Virtax API key: set VIRTAX_API_KEY, or put the key in ~/virtax-one/.virtax-state/api-key" >&2; exit 1; }
fi
export VIRTAX_API_KEY
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
STATE="$ROOT/run/tinybank.env"   # ids of what start-app.sh made: BASE, NET, DISK, MACHINE
IMAGE=docker.io/library/busybox:1.37   # get-node.sh adds Node
MEMORY="${MEMORY:-1G}"

[ -f "$STATE" ] && . "$STATE"
forget() { sed -i "/^$1=/d" "$STATE"; }
remember() { mkdir -p "$ROOT/run"; echo "$1=$2" >> "$STATE"; sync "$STATE"; }

# Run a vx command that removes or stops something; one that is gone already is fine (exit code 3).
gone_is_fine() { local code=0; "$@" || code=$?; [ $code = 0 ] || [ $code = 3 ]; }

# Ask the app from inside the machine; prints "<status> <body>".
ask() { # METHOD PATH [BODY]
  timeout 20 vx machine exec "$MACHINE" --no-terminal -- node -e '
    const [method, path, body] = process.argv.slice(1);
    fetch("http://127.0.0.1:8080" + path, { method, body: body || undefined })
      .then(async (r) => console.log(r.status, (await r.text()).trim()))
      .catch((e) => { console.error(String(e.cause || e)); process.exit(1); });' "$1" "$2" "${3:-}"
}
# busybox comes without a machine id; copies are told apart by it.
give_machine_id() {
  vx machine exec "$MACHINE" --no-terminal -- sh -c \
    '[ -s /etc/machine-id ] || cat /proc/sys/kernel/random/uuid | tr -d - > /etc/machine-id' </dev/null
}
wait_verify() {
  local i out
  for i in $(seq 40); do
    if out=$(ask GET /verify 2>/dev/null) && [ -n "$out" ]; then echo "/verify answers: $out"; return 0; fi
    sleep 1
  done
  echo "the app did not answer /verify" >&2; timeout 10 vx machine logs "$MACHINE" >&2; return 1
}
# Sets SERVICES to the options that give a new machine the helper of helper/, if this cluster has it. It may still
# have it under its old name.
find_helper() {
  local name; SERVICES=()
  name=$(vx --json guest-service list | jq -r '[.guestServices[].name | select(. == "rhod-helper" or . == "rewind-helper")] | sort | last // empty')
  [ -z "$name" ] || SERVICES=(--service "$name")
}
# For the live tests: is GOT like WANT? Sets fails=1 when not. With $RAW, a file, every answer is added to it as JSON.
check() { # WHAT WANT GOT
  local ok=true
  if [[ "$3" == $2 ]]; then echo "ok    $1: $3"; else echo "FAIL  $1: wanted $2, got $3"; fails=1 ok=false; fi
  [ -z "${RAW:-}" ] || jq -nc --arg test "$(basename "$0" .sh)" --arg what "$1" --arg got "${3//$ROOT\//}" --argjson ok $ok \
    '{at: (now | todate), test: $test, what: $what, got: $got, ok: $ok}' >> "$RAW"
}
