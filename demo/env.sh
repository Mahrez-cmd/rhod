# Shared settings, sourced by the other scripts.
export PATH="$HOME/.local/bin:$PATH"
export VIRTAX_API="${VIRTAX_API:-10.0.2.15}"
export VIRTAX_API_KEY="${VIRTAX_API_KEY:-$(cat "$HOME/virtax-one/.virtax-state/api-key")}"
DEMO="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STATE="$DEMO/.state"   # ids of what start-app.sh made: NET, DISK, MACHINE
IMAGE=docker.io/library/busybox:1.37   # Node is added by get-node.sh: the node image would not download here
MEMORY="${MEMORY:-1G}"

[ -f "$STATE" ] && . "$STATE"
remember() { echo "$1=$2" >> "$STATE"; sync "$STATE"; }

# Ask the app from inside the machine; prints "<status> <body>".
ask() { # METHOD PATH [BODY]
  timeout 20 vx machine exec "$MACHINE" --no-terminal -- node -e '
    const [method, path, body] = process.argv.slice(1);
    fetch("http://127.0.0.1:8080" + path, { method, body: body || undefined })
      .then(async (r) => console.log(r.status, (await r.text()).trim()))
      .catch((e) => { console.error(String(e.cause || e)); process.exit(1); });' "$1" "$2" "${3:-}"
}
wait_verify() {
  local i out
  for i in $(seq 40); do
    if out=$(ask GET /verify 2>/dev/null) && [ -n "$out" ]; then echo "/verify answers: $out"; return 0; fi
    sleep 1
  done
  echo "the app did not answer /verify" >&2; timeout 10 vx machine logs "$MACHINE" >&2; return 1
}
