#!/usr/bin/env bash
# Check that everything rhod needs is here. Node is put in ~/.local when it is missing or
# cannot run TypeScript; nothing else is installed and sudo is not used.
set -euo pipefail
cd "$(dirname "$0")"
path_before=$PATH
export PATH="$HOME/.local/bin:$PATH"
missing=0
ok() { echo "ok       $1"; }
bad() { echo "missing  $1"; echo "         $2"; missing=1; }

[ "$(uname -sm)" = "Linux x86_64" ] || bad "Linux on x86-64" "this is $(uname -sm)"
for tool in curl jq tar xz; do
  if command -v $tool >/dev/null; then ok $tool; else
    pkg=$tool; [ $tool != xz ] || pkg=xz-utils
    bad $tool "sudo apt install $pkg"
  fi
done
if command -v vx >/dev/null; then ok "$(vx version)"; else bad vx "install Virtax first: https://docs.virtax.dev"; fi
[ $missing = 0 ] || exit 1

runs_ts() { command -v node >/dev/null && node -e 'process.exit(process.features.typescript ? 0 : 1)' 2>/dev/null; }
if ! runs_ts; then
  . scripts/node-dist.sh
  echo "         getting Node $NODE_VERSION from nodejs.org"
  fetch_node
  mkdir -p ~/.local/share ~/.local/bin
  tar -xJf "$CACHE/$NODE_NAME.tar.xz" -C ~/.local/share
  for b in node npm npx; do ln -sf "$HOME/.local/share/$NODE_NAME/bin/$b" ~/.local/bin/$b; done
  hash -r
fi
if runs_ts; then ok "node $(node --version)"; else bad "node with TypeScript" "install Node 22.18 or later from https://nodejs.org"; fi

if [ -z "${VIRTAX_API:-}" ]; then
  bad "the address of your cluster" "export VIRTAX_API=ADDRESS, where its API answers; vx node list then shows its nodes"
elif [ -z "${VIRTAX_API_KEY:-}" ] && [ ! -r "$HOME/virtax-one/.virtax-state/api-key" ]; then
  bad "the Virtax API key" "set VIRTAX_API_KEY, or put the key in ~/virtax-one/.virtax-state/api-key"
elif . scripts/env.sh && workers=$(timeout 20 vx --json node list | jq -er '.members[] | select(.kind == "worker" and .health == "alive") | "\(.name) \(.at)"'); then
  ok "cluster at $VIRTAX_API, worker $(cut -d' ' -f1 <<< "$workers" | paste -sd' ')"
  # Virtax gives machines addresses that only their own worker has a route to, and Rhod talks to its copies at them.
  here=$(ip -o addr | awk '{ sub("/.*", "", $4); print $4 }')
  if elsewhere=$(cut -d' ' -f2 <<< "$workers" | grep -vxFf <(echo "$here")); then
    bad "a way to the machines: they run on $(grep -F "$(head -1 <<< "$elsewhere")" <<< "$workers" | head -1 | cut -d' ' -f1), which is another computer" "run Rhod on that server; its machines cannot be reached from here"
  fi
else
  bad "a working cluster at $VIRTAX_API" "vx node list shows no worker that is alive"
fi
[ $missing = 0 ] || exit 1

mkdir -p ~/.local/bin
if [ -L ~/.local/bin/rhod ] || [ ! -e ~/.local/bin/rhod ]; then
  ln -sfn "$PWD/bin/rhod.ts" ~/.local/bin/rhod; ok "rhod command, for $PWD"
else
  echo "note     ~/.local/bin/rhod is something else; use bin/rhod.ts here instead of rhod"
fi
case ":$path_before:" in *":$HOME/.local/bin:"*) ;; *)
  echo "note     ~/.local/bin is not on your PATH; for the rhod command: export PATH=\"\$HOME/.local/bin:\$PATH\"" ;;
esac
echo "Ready. Next: ./hunt.sh or ./demo.sh"
