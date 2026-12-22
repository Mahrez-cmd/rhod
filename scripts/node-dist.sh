# Sourced: fetches the Node release from nodejs.org into .cache and checks its SHA-256.
NODE_VERSION=v22.22.1
NODE_NAME=node-$NODE_VERSION-linux-x64
CACHE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/.cache"

fetch_node() {
  local url=https://nodejs.org/dist/$NODE_VERSION
  mkdir -p "$CACHE"
  # -4: some hosts have broken IPv6. -C -: resume a partial download.
  [ -s "$CACHE/SHASUMS256.txt" ] || curl -4 -fsS --retry 5 --retry-all-errors --max-time 60 -o "$CACHE/SHASUMS256.txt" "$url/SHASUMS256.txt"
  check_node && return
  curl -4 -fsS --retry 5 --retry-all-errors --max-time 300 -C - -o "$CACHE/$NODE_NAME.tar.xz" "$url/$NODE_NAME.tar.xz"
  check_node || { rm -f "$CACHE/$NODE_NAME.tar.xz"; echo "the Node download is damaged; run this again" >&2; return 1; }
}
check_node() { [ -f "$CACHE/$NODE_NAME.tar.xz" ] && (cd "$CACHE" && grep " $NODE_NAME.tar.xz\$" SHASUMS256.txt | sha256sum --status -c -); }
